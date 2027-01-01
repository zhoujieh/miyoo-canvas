// @ts-check
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { disposeQuietly } from '@miyoo/schema/errors';
import { sanitizeCanvasZoomMessage, subscribeAllBridgeInspections } from '../board/board-bridge';
import { createLiveScheduler, MAX_UNBOUND_TOTAL, PUBLIC_MAX_UNBOUND_TOTAL } from '../board/live-scheduler.mjs';
import { capacity } from '../board/live-budget.mjs';
import { buildAllBoardSources, buildBoardOrderIndex, collectParkedBoards, pauseLiveDisplays } from '../board/live-pool.mjs';
import { measureViewport, viewportObstacle } from '../workspace/viewport-insets.mjs';
import { clampZoom, useFlowAdapter } from '../flow/flow-adapter';
import { animateCamera, reducedMotion } from '../ui/motion';
import { canvasDensity, shouldHideBoardTitles } from '../ui/panel-state.mjs';
import { SCENE_FIT_CEILING, applySceneSwitchCamera, defaultCamera, fitSceneCamera, resolveSceneMountCamera, titleGeometry } from './camera-session.mjs';
import { broadcastBridgeCommand } from './use-canvas-viewport-input';
import { shouldDeselectOnBridgeEscape } from './board-selection.mjs';
import { isClientPointInCommentSafeZone } from '../review/review-geometry.mjs';
import { projectSlugFromLocation, projectUrl, withPageTokenHeaders } from '../lib/project-path.mjs';
import {
  NATIVE_LIVE_LAUNCH_EVENT,
  NATIVE_SIM_CHANGED_EVENT,
  buildExpandedNativeSceneAndLink,
  findMatchingNativeBoard,
  findScenePrewarmBoard,
  setPendingNativeLaunch,
} from '../board/native-live-model.mjs';
import { boardLocalPosition } from './canvas-guides.mjs';

export function useCanvasLiveRuntime(/** @type {any} */ {
  active,
  scene,
  model,
  runtime,
  previews,
  primarySelected,
  drafts,
  bridges,
  isPublicReview,
  scope,
  area,
  camera,
}) {
  const sources = useMemo(() => buildAllBoardSources({ model, scene, runtime, previews }), [model, scene, runtime, previews]);
  const sceneBoardIds = useMemo(() => new Set(scene.boards.map((/** @type {any} */ board) => board.id)), [scene.boards]);
  const policy = runtime?.policy.liveBudget;
  const ceiling = capacity(navigator, policy);
  const [live, setLive] = useState(() => new Map());
  const scheduler = useRef(/** @type {any} */ (null));
  const schedulerLimitRef = useRef(0);
  const wake = useRef(/** @type {any} */ (null));
  const throttledRef = useRef(false);
  const hasParkedRef = useRef(false);
  const snapVersionRef = useRef(0);
  const updateLiveRef = useRef(/** @type {any} */ (null));

  useLayoutEffect(() => {
    const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
    const projectSlug = projectSlugFromLocation() || 'default';
    bridges?.configureSnapshotStore?.({
      origin,
      projectSlug,
      isPublicReview,
      viewerScope: runtime?.viewerScope || runtime?.viewerAuthorId || scope || '',
    });
  }, [bridges, isPublicReview, runtime?.viewerScope, runtime?.viewerAuthorId, scope]);

  const updateLive = useCallback(() => {
    clearTimeout(wake.current);
    if (!sources.size) {
      scheduler.current = null;
      throttledRef.current = false;
      hasParkedRef.current = false;
      setLive((/** @type {any} */ previous) => (previous.size ? new Map() : previous));
      return;
    }
    if (!active) {
      scheduler.current = null;
      throttledRef.current = false;
      hasParkedRef.current = false;
      setLive((/** @type {any} */ previous) => pauseLiveDisplays({ previous, sceneBoardIds, sources }));
      return;
    }
    const maxUnboundTotal = isPublicReview ? PUBLIC_MAX_UNBOUND_TOTAL : MAX_UNBOUND_TOTAL;
    if (!scheduler.current || schedulerLimitRef.current !== maxUnboundTotal) {
      scheduler.current = createLiveScheduler({ maxUnboundTotal });
      schedulerLimitRef.current = maxUnboundTotal;
    }
    const { local, full } = measureViewport(area.current);
    const now = performance.now();
    const { displays: next, wake: deadline, throttled } = scheduler.current({
      sceneId: scene.id,
      boards: scene.boards,
      allBoards: model?.boards,
      sources,
      full,
      local,
      view: camera.current,
      selection: primarySelected,
      drafts,
      budget: { areaRatio: policy?.areaRatio, maxFrames: ceiling },
      settled: (/** @type {any} */ id) => Boolean(bridges?.get?.(id)?.settled),
      snapshotRevision: (/** @type {any} */ id) => bridges?.snapshotRevision?.(id) ?? 0,
      hasSnapshot: (/** @type {any} */ id) => Boolean(bridges?.hasSnapshot?.(id) || model?.boards?.get(id)?.poster),
      hasGoodSnapshot: (/** @type {any} */ id) => Boolean(bridges?.hasGoodSnapshot?.(id) || model?.boards?.get(id)?.poster),
      hasFreshSnapshot: (/** @type {any} */ id) => Boolean(bridges?.hasFreshSnapshot?.(id) || model?.boards?.get(id)?.poster),
    }, now);
    throttledRef.current = Boolean(throttled);
    hasParkedRef.current = [...next].some((/** @type {any} */ [id, display]) => display === 'warm' && !sceneBoardIds.has(id));
    if (Number.isFinite(deadline)) wake.current = setTimeout(() => updateLiveRef.current(), Math.ceil(deadline - now));
    setLive((/** @type {any} */ previous) => (previous.size === next.size && [...next].every((/** @type {any} */ [id, display]) => previous.get(id) === display) ? previous : next));
  }, [active, bridges, ceiling, isPublicReview, model, policy?.areaRatio, scene, sceneBoardIds, primarySelected, sources, drafts, area, camera]);

  const parkedBoards = useMemo(() => collectParkedBoards({ scene, live, allBoards: model?.boards }), [scene, live, model]);
  const boardOrder = useMemo(() => buildBoardOrderIndex({ allBoards: model?.boards, sceneBoards: scene.boards }), [model, scene.boards]);
  useLayoutEffect(() => { updateLiveRef.current = updateLive; }, [updateLive]);

  useLayoutEffect(() => {
    snapVersionRef.current = bridges?.snapshotStateVersion?.() ?? 0;
    updateLive();
    const unsub = active && bridges?.subscribe ? bridges.subscribe(() => {
      const nextSnapVersion = bridges?.snapshotStateVersion?.() ?? 0;
      const snapChanged = nextSnapVersion !== snapVersionRef.current;
      snapVersionRef.current = nextSnapVersion;
      if (throttledRef.current || hasParkedRef.current || snapChanged) updateLiveRef.current?.();
    }) : null;
    return () => {
      clearTimeout(wake.current);
      unsub?.();
    };
  }, [active, bridges, updateLive]);

  return { sources, live, parkedBoards, boardOrder, updateLive, updateLiveRef };
}

export function useCanvasBridgeSubscriptions(/** @type {any} */ {
  active,
  bridges,
  area,
  gestureController = null,
  latestRef = null,
  sceneRef = null,
  selectedListRef = null,
  zoomToolRef = null,
  flowLinksRef = null,
  gesture = gestureController?.gestureRef,
  canvasBridgeRef = null,
}) {
  useEffect(() => {
    if (!active) return;
    return subscribeAllBridgeInspections(bridges, (/** @type {any} */ boardId, /** @type {any} */ frame, /** @type {any} */ message) => {
      const current = latestRef?.current?.canvasBridge ?? canvasBridgeRef?.current;
      const viewport = area.current;
      const currentScene = latestRef?.current?.scene ?? sceneRef?.current;
      const selectedList = latestRef?.current?.selectedList ?? selectedListRef?.current ?? [];
      const zoomTool = latestRef?.current?.zoomTool ?? zoomToolRef?.current;
      const flowLinks = latestRef?.current?.flowLinks ?? flowLinksRef?.current;
      if (!current || !viewport || !currentScene?.boards?.some((/** @type {any} */ board) => board.id === boardId)) return;
      if (message.type === BRIDGE_PAGE_TYPES.SHORTCUT && ['zoom-fit', 'zoom-in', 'zoom-out'].includes(message.key)) {
        current.runZoomCommand(message.key);
      } else if (message.type === BRIDGE_PAGE_TYPES.SHORTCUT && (message.key === 'z' || message.key === 'z-up')) {
        if (message.key === 'z') {
          viewport.focus?.({ preventScroll: true });
          zoomTool?.handleBridgeKeyDown();
        } else {
          zoomTool?.handleBridgeKeyUp();
        }
      } else if (message.type === BRIDGE_PAGE_TYPES.SHORTCUT && message.key === 'escape' &&
          shouldDeselectOnBridgeEscape({
            mode: current.mode,
            inspectedBoardId: current.inspectedBoardId,
            hasOpenDialog: Boolean(document.querySelector('dialog[open]')),
            selectedCount: selectedList.length,
          })) {
        current.select(null, true);
        viewport.focus?.({ preventScroll: true });
      } else if (message.type === BRIDGE_PAGE_TYPES.CANVAS_ZOOM) {
        const sanitized = sanitizeCanvasZoomMessage(message);
        if (!sanitized) return;
        const unit = sanitized.deltaMode === 1 ? 16 : sanitized.deltaMode === 2 ? (sanitized.pageHeight || viewport.clientHeight) : 1;
        const factor = sanitized.factor !== undefined
          ? sanitized.factor
          : Math.exp(Math.max(-4, Math.min(4, -sanitized.deltaY * unit * 0.005)));
        if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return;
        current.stopCamera();
        broadcastBridgeCommand(bridges, BRIDGE_COMMANDS.CLEAR_HOVER, undefined, frame);
        const rect = viewport.getBoundingClientRect();
        current.zoomAt((/** @type {any} */ previous) => previous * factor, sanitized.x - rect.left, sanitized.y - rect.top, sanitized.dx, sanitized.dy);
      } else if (message.type === BRIDGE_PAGE_TYPES.FOLLOW_LINK && typeof message.edgeId === 'string') {
        if (current.mode !== 'preview' || viewport.hasAttribute('data-space-pan')) return;
        flowLinks?.setHoveredAnchorLinkId(null);
        const edge = current.edges.find((/** @type {any} */ item) => item.id === message.edgeId && item.from === boardId);
        if (edge) (flowLinks ? flowLinks.triggerLinkFollow({ linkId: edge.id, targetBoardId: edge.to }) : current.follow(edge.to));
      } else if (message.type === BRIDGE_PAGE_TYPES.LINK_ANCHOR_HOVER) {
        const nextId = current.mode === 'preview' && typeof message.edgeId === 'string' && message.edgeId ? message.edgeId : null;
        flowLinks?.setHoveredAnchorLinkId(nextId);
      } else if (message.type === BRIDGE_PAGE_TYPES.SPACE && typeof message.active === 'boolean') {
        if (message.active) {
          current.setSpacePan(true, frame);
        } else {
          const keep = message.reason === 'blur' && (
            gestureController
              ? gestureController.shouldKeepSpaceOnBridgeBlur({
                  hasFocus: Boolean(document.hasFocus?.()),
                  isViewportFocused: document.activeElement === viewport,
                })
              : Boolean(document.hasFocus?.() && (document.activeElement === viewport || gesture?.current?.space))
          );
          if (!keep) current.setSpacePan(false);
        }
      }
    });
  }, [active, bridges, area, gestureController, latestRef, sceneRef, selectedListRef, zoomToolRef, flowLinksRef, gesture, canvasBridgeRef]);
}

export function useCanvasNativeLive(/** @type {any} */ {
  active,
  isPublicReview,
  scene,
  bridges,
  propertyHistory,
  latestRef,
  follow,
  select,
}) {
  const prewarmedBoardsRef = useRef(new Set());
  const [pendingNativePrompt, setPendingNativePrompt] = useState(/** @type {any} */ (null));
  const [expandingNative, setExpandingNative] = useState(false);

  useEffect(() => {
    if (!active || isPublicReview) return;
    const targetBoard = findScenePrewarmBoard(scene, { isPublicReview });
    if (!targetBoard) return;
    const key = `${scene?.id ?? ''}:${targetBoard.id}`;
    if (prewarmedBoardsRef.current.has(key)) return;
    prewarmedBoardsRef.current.add(key);
    void disposeQuietly(fetch(projectUrl('/api/native-live'), {
      method: 'POST',
      headers: withPageTokenHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action: 'prewarm', boardId: targetBoard.id }),
    }).then(() => {
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        const platform = targetBoard.source?.platform ? String(targetBoard.source.platform).toLowerCase() : '';
        window.dispatchEvent(new CustomEvent(NATIVE_SIM_CHANGED_EVENT, { detail: { platform, phase: 'prewarm' } }));
      }
    }));
  }, [active, isPublicReview, scene]);

  const dispatchNativeLaunch = useCallback((/** @type {any} */ boardId, /** @type {any} */ payload) => {
    const launchDetail = {
      boardId,
      ...(payload?.route ? { overrideRoute: payload.route } : {}),
      ...(payload?.scheme ? { overrideScheme: payload.scheme } : {}),
      ...(payload?.params ? { params: payload.params } : {}),
      ...(payload?.presentation ? { presentation: payload.presentation } : {}),
    };
    setPendingNativeLaunch(boardId, launchDetail);
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(NATIVE_LIVE_LAUNCH_EVENT, { detail: launchDetail }));
    }
  }, []);

  useEffect(() => {
    if (!active || isPublicReview || typeof bridges?.onOpenNative !== 'function') return undefined;
    return bridges.onOpenNative((/** @type {any} */ sourceBoardId, /** @type {any} */ payload) => {
      const currentScene = latestRef.current?.scene;
      if (!currentScene?.boards?.some((/** @type {any} */ b) => b.id === sourceBoardId)) return;
      const target = /** @type {any} */ (findMatchingNativeBoard)({
        sourceBoardId,
        boards: currentScene.boards,
        edges: currentScene.edges,
        payload,
      });
      if (target) {
        setPendingNativePrompt(null);
        dispatchNativeLaunch(target.id, payload);
        follow(target.id, true);
        return;
      }
      setPendingNativePrompt({ sourceBoardId, payload, key: Date.now() });
    });
  }, [active, isPublicReview, bridges, latestRef, dispatchNativeLaunch, follow]);

  const handleExpandNativeBoard = useCallback(async () => {
    if (!pendingNativePrompt || expandingNative || !propertyHistory?.addScene) return;
    const { sourceBoardId, payload } = pendingNativePrompt;
    const currentScene = latestRef.current?.scene;
    const currentModel = latestRef.current?.model;
    const sourceBoard = currentScene?.boards?.find((/** @type {any} */ b) => b.id === sourceBoardId)
      ?? currentModel?.boards?.get?.(sourceBoardId)
      ?? null;
    if (!sourceBoard) { setPendingNativePrompt(null); return; }
    const latestData = latestRef.current?.data;
    const rawSourceScene = (latestData?.canvas?.scenes ?? []).find((/** @type {any} */ item) => item?.id === sourceBoardId) ?? null;
    const existingIds = new Set();
    for (const key of ['scenes', 'groups', 'pages', 'links', 'elements']) {
      for (const item of latestData?.canvas?.[key] ?? []) {
        if (item?.id) existingIds.add(item.id);
      }
    }
    const { scene: newScene, link, worldPos } = buildExpandedNativeSceneAndLink({
      sourceBoard,
      rawSourceScene,
      sceneBoards: currentScene.boards ?? [],
      payload,
      existingIds,
    });
    const localPos = currentModel ? boardLocalPosition(currentModel, sourceBoard, worldPos) : worldPos;
    setExpandingNative(true);
    try {
      const res = await propertyHistory.addScene(newScene, {
        link,
        layoutNodes: { [newScene.id]: localPos },
      });
      if (res?.ok) {
        setPendingNativePrompt(null);
        dispatchNativeLaunch(newScene.id, payload);
        select(newScene.id, false);
      } else if (propertyHistory?.report) {
        propertyHistory.report(res);
      }
    } finally {
      setExpandingNative(false);
    }
  }, [pendingNativePrompt, expandingNative, propertyHistory, latestRef, dispatchNativeLaunch, select]);

  return { pendingNativePrompt, setPendingNativePrompt, expandingNative, handleExpandNativeBoard };
}

export function useCanvasViewportObserver(/** @type {any} */ { active, mobile, area, behavior, fitView, updateLive }) {
  const fitRef = useRef(fitView);
  const measured = useRef(/** @type {any} */ (null));
  useLayoutEffect(() => { fitRef.current = fitView; }, [fitView]);
  useLayoutEffect(() => {
    if (!active) return;
    const viewport = area.current;
    function measure() {
      const rect = viewport.getBoundingClientRect();
      const size = rect.width + '×' + rect.height;
      if (size !== measured.current && behavior.current !== 'free') fitRef.current(behavior.current);
      measured.current = size;
      updateLive();
    }
    const observer = new ResizeObserver(measure);
    const visibility = new MutationObserver(measure);
    observer.observe(viewport);
    for (const panel of viewport.closest('.workspace').querySelectorAll(viewportObstacle)) {
      observer.observe(panel);
      visibility.observe(panel, { attributes: true, attributeFilter: ['inert', 'hidden'] });
    }
    return () => { observer.disconnect(); visibility.disconnect(); };
  }, [active, mobile, area, behavior, updateLive]);
}

export function useCanvasCameraActions(/** @type {any} */ { area, adapter, behavior, clusterZoom: _clusterZoom, fitCeiling, fitView, stopCamera, zoomStep }) {
  const zoomAt = useCallback((/** @type {any} */ resolveZoom, /** @type {any} */ x, /** @type {any} */ y, dx = 0, dy = 0) => {
    behavior.current = 'free';
    const previous = adapter.getCamera();
    const s = Math.min(5, Math.max(0.02, resolveZoom(previous.s)));
    adapter.setCamera({
      x: previous.x + x / previous.s - (x + dx) / s,
      y: previous.y + y / previous.s - (y + dy) / s,
      s,
    });
  }, [adapter, behavior]);

  const zoomAroundCenter = useCallback((/** @type {any} */ resolveZoom) => {
    stopCamera();
    const { local } = measureViewport(area.current);
    zoomAt(resolveZoom, (local.left + local.right) / 2, (local.top + local.bottom) / 2);
  }, [area, stopCamera, zoomAt]);

  const runZoomCommand = useCallback((/** @type {any} */ action) => {
    if (action === 'zoom-fit') {
      stopCamera();
      fitCeiling.current = 0.9;
      fitView('fit', undefined, true);
    } else if (action === 'zoom-out') zoomAroundCenter((/** @type {any} */ previous) => previous / zoomStep);
    else if (action === 'zoom-in') zoomAroundCenter((/** @type {any} */ previous) => previous * zoomStep);
  }, [fitCeiling, fitView, stopCamera, zoomAroundCenter, zoomStep]);

  return { zoomAt, zoomAroundCenter, runZoomCommand };
}

const fitEntries = (/** @type {any} */ view, /** @type {any} */ entries, /** @type {any} */ ceiling) => fitSceneCamera(view, entries, ceiling, clampZoom);

export function useCanvasCameraController(/** @type {any} */ {
  area,
  scene,
  primarySelected,
  cameraSession,
  initialView,
  cameraOrigin,
  boardFocus,
  cameraStore,
  cameraControlRef,
  latestRef,
  zoomStep,
}) {
  const clusterZoom = useRef(0);
  const sceneEntering = useRef(false);
  const [saved] = useState(() => cameraSession.view(scene.id));
  const [destination] = useState(() => {
    if (saved) return { x: -saved.x / saved.zoom, y: -saved.y / saved.zoom, s: saved.zoom };
    if (initialView && (initialView.x || initialView.y)) {
      return { x: initialView.x ?? 0, y: initialView.y ?? 0, s: clampZoom(initialView.zoom ?? 0.6) };
    }
    return defaultCamera;
  });
  const enteringScene = Boolean(cameraOrigin && (!cameraOrigin.sceneId || cameraOrigin.sceneId === scene.id));
  const fitCeiling = useRef(enteringScene ? SCENE_FIT_CEILING : clampZoom(initialView?.zoom ?? SCENE_FIT_CEILING));
  const [initialCamera] = useState(() => resolveSceneMountCamera({
    enteringScene, destination, scene, boardFocus, reduced: reducedMotion(), clamp: clampZoom,
  }));
  const behavior = useRef((!enteringScene && destination !== defaultCamera) || enteringScene ? 'free' : 'fit');
  const camera = useRef({ x: -initialCamera.x * initialCamera.s, y: -initialCamera.y * initialCamera.s, zoom: initialCamera.s });
  const [zoomTier, setZoomTier] = useState(() => ({
    density: canvasDensity(initialCamera.s),
    hideTitles: shouldHideBoardTitles(initialCamera.s),
  }));
  latestRef.current.zoomTier = zoomTier;

  const stopCamera = useCallback(() => {
    cancelAnimationFrame(clusterZoom.current);
    sceneEntering.current = false;
    area.current?.removeAttribute('data-camera-moving');
  }, [area]);

  useLayoutEffect(() => stopCamera, [stopCamera]);
  useLayoutEffect(() => {
    const plane = area.current;
    if (!plane) return undefined;
    cameraStore.bindPlane(plane);
    cameraStore.update(camera.current, { plane, moving: false });
    return () => {
      cameraStore.setMoving(false);
      cameraStore.unbindPlane(plane);
    };
  }, [area, cameraStore]);

  const adapter = useFlowAdapter(initialCamera, (/** @type {any} */ viewport) => {
    if (!area.current) return;
    camera.current = viewport;
    const titleGeom = titleGeometry(viewport.zoom);
    const style = area.current.style;
    style.setProperty('--board-title-scale', titleGeom.scale);
    style.setProperty('--canvas-caption-gap', titleGeom.height + Math.max(8, 12 * viewport.zoom) + 'px');
    style.setProperty('--canvas-highlight-width', Math.max(0.9, 1.25 * viewport.zoom) + 'px');
    style.setProperty('--board-outline-width', Math.max(0.9, 1.25 * viewport.zoom) / viewport.zoom + 'px');
    style.setProperty('--board-outline-idle', 1 / viewport.zoom + 'px');
    style.setProperty('--grid-x', (viewport.x % 18 + 18) % 18 + 'px');
    style.setProperty('--grid-y', (viewport.y % 18 + 18) % 18 + 'px');
    const nextDensity = canvasDensity(viewport.zoom);
    const nextHideTitles = shouldHideBoardTitles(viewport.zoom);
    if (area.current.dataset.density !== nextDensity) area.current.dataset.density = nextDensity;
    area.current.toggleAttribute('data-board-titles-hidden', nextHideTitles);
    if (latestRef.current.zoomTier.density !== nextDensity || latestRef.current.zoomTier.hideTitles !== nextHideTitles) {
      const nextTier = { density: nextDensity, hideTitles: nextHideTitles };
      latestRef.current.zoomTier = nextTier;
      setZoomTier(nextTier);
    }
    latestRef.current.updateLive?.();
    latestRef.current.guidePaint?.();
    if (!sceneEntering.current) cameraSession.update(latestRef.current.scene.id, viewport);
  }, { planeRef: area, cameraStore });

  const fitView = useCallback((/** @type {any} */ which, /** @type {any} */ id = primarySelected, animate = false, /** @type {any} */ onComplete) => {
    const target = scene.boards.find((/** @type {any} */ board) => board.id === id) ?? scene.boards[0];
    const focus = which === 'focus' && Boolean(target);
    behavior.current = focus ? 'focus' : 'fit';
    const next = fitEntries(area.current, focus ? [target] : [...scene.boards, ...scene.captions], focus ? 1 : fitCeiling.current);
    const prev = adapter.getCamera();
    if (!animate || (Math.abs(prev.x - next.x) < 0.5 && Math.abs(prev.y - next.y) < 0.5 && Math.abs(prev.s - next.s) < 0.001)) return (adapter.setCamera(next), onComplete?.());
    behavior.current = 'free';
    animateCamera(adapter, next, clusterZoom, area.current, () => { behavior.current = focus ? 'focus' : 'fit'; onComplete?.(); });
  }, [adapter, area, scene, primarySelected]);

  const { zoomAt, zoomAroundCenter, runZoomCommand } = useCanvasCameraActions({
    area, adapter, behavior, clusterZoom, fitCeiling, fitView, stopCamera, zoomStep,
  });

  const expandCluster = useCallback((/** @type {any} */ { x, y }) => {
    const bounds = area.current.getBoundingClientRect();
    const previous = adapter.getCamera();
    const target = Math.max(1, Math.min(1.5, previous.s * 2));
    const anchorX = x - bounds.left;
    const anchorY = y - bounds.top;
    behavior.current = 'free';
    animateCamera(adapter, {
      x: previous.x + anchorX / previous.s - anchorX / target,
      y: previous.y + anchorY / previous.s - anchorY / target,
      s: target,
    }, clusterZoom, area.current);
  }, [adapter, area]);

  const positionMarker = useCallback((/** @type {any} */ dx, /** @type {any} */ dy) => {
    stopCamera();
    behavior.current = 'free';
    if (!dx && !dy) return;
    const { x, y, s } = adapter.getCamera();
    animateCamera(adapter, { x: x - dx / s, y: y - dy / s, s }, clusterZoom, area.current);
  }, [adapter, area, stopCamera]);

  const pan = useCallback((/** @type {any} */ dx, /** @type {any} */ dy) => {
    stopCamera();
    behavior.current = 'free';
    const previous = adapter.getCamera();
    adapter.setCamera({ ...previous, x: previous.x - dx / previous.s, y: previous.y - dy / previous.s });
  }, [adapter, stopCamera]);

  useEffect(() => {
    if (!cameraControlRef) return;
    cameraControlRef.current = { pan, positionMarker };
    return () => { if (cameraControlRef.current?.pan === pan) cameraControlRef.current = null; };
  }, [cameraControlRef, pan, positionMarker]);

  const applySceneCamera = useCallback(() => {
    applySceneSwitchCamera({
      plane: area.current, scene, enteringScene, boardFocus, reduced: reducedMotion(), clamp: clampZoom,
      adapter, animateCamera, frameRef: clusterZoom, behaviorRef: behavior,
      fitCeilingRef: fitCeiling, sceneEnteringRef: sceneEntering, cameraSession,
    });
  }, [adapter, area, boardFocus, cameraSession, enteringScene, scene]);

  return {
    adapter,
    camera,
    behavior,
    clusterZoom,
    zoomTier,
    enteringScene,
    stopCamera,
    fitView,
    zoomAt,
    zoomAroundCenter,
    runZoomCommand,
    expandCluster,
    positionMarker,
    pan,
    applySceneCamera,
  };
}

export function useCanvasCommentPointer(/** @type {any} */ {
  active,
  mode,
  area,
  bridges,
  primarySelected,
  live,
  setPointer,
  canCollaborateAgent,
  isPublicReview,
  onFreeCanvasChat,
  gestureCtrl,
}) {
  const selectedFrame = live.get(primarySelected) === 'live' ? bridges.get(primarySelected) : null;
  const selectedDocument = selectedFrame?.documentKey;

  useLayoutEffect(() => {
    setPointer(null);
    if (!active || mode !== 'comment') return;
    const clear = () => setPointer(null);
    window.addEventListener('blur', clear);
    const unsubscribe = selectedDocument && selectedFrame.subscribeInspection((/** @type {any} */ message) => {
      if (message.type !== BRIDGE_PAGE_TYPES.COMMENT_POINTER || bridges.get(primarySelected) !== selectedFrame ||
          selectedFrame.documentKey !== selectedDocument || (message.point && area.current?.hasAttribute('data-space-pan'))) return;
      if (message.point && !isClientPointInCommentSafeZone(message.point)) setPointer({ ...message.point, frame: selectedDocument });
      else setPointer((/** @type {any} */ previous) => previous?.frame === selectedDocument ? null : previous);
    });
    return () => { window.removeEventListener('blur', clear); unsubscribe?.(); };
  }, [active, mode, selectedFrame, selectedDocument, primarySelected, bridges, area, setPointer]);

  const handleCommentPointerMove = useCallback((/** @type {any} */ event) => {
    if (mode !== 'comment') return;
    const inSafeZone = isClientPointInCommentSafeZone({ x: event.clientX, y: event.clientY });
    const overInteractiveControl = Boolean(inSafeZone || event.target.closest?.('[data-canvas-controls], .board-heading, .board-title-actions, .section-title-capsule, .canvas-guide, .companion-entry-portal, .unified-pin-layer, .canvas-pin-layer, .canvas-inline-surface, button:not(.board-hit-target), a, input, textarea, select, [contenteditable], [role="dialog"], [role="menu"]'));
    const canFreeChatPointer = Boolean(canCollaborateAgent && !isPublicReview && onFreeCanvasChat && !overInteractiveControl);
    const overValidTarget = Boolean(!inSafeZone && (event.target.closest?.('.board-hit-target') || canFreeChatPointer));
    if (overValidTarget && event.pointerType !== 'touch' && !area.current?.hasAttribute('data-space-pan')) {
      if (!event.buttons) setPointer({ x: event.clientX, y: event.clientY });
      else if (gestureCtrl.gestureRef.current?.moved) setPointer(null);
    } else setPointer(null);
  }, [area, canCollaborateAgent, gestureCtrl, isPublicReview, mode, onFreeCanvasChat, setPointer]);

  return { handleCommentPointerMove };
}
