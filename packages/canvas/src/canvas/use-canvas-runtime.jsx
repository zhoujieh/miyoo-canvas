import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { sanitizeCanvasZoomMessage, subscribeAllBridgeInspections } from '../board/board-bridge';
import { createLiveScheduler, MAX_UNBOUND_TOTAL, PUBLIC_MAX_UNBOUND_TOTAL } from '../board/live-scheduler.mjs';
import { capacity } from '../board/live-budget.mjs';
import { buildAllBoardSources, buildBoardOrderIndex, collectParkedBoards, pauseLiveDisplays } from '../board/live-pool.mjs';
import { measureViewport, viewportObstacle } from '../workspace/viewport-insets.mjs';
import { broadcastBridgeCommand } from './use-canvas-viewport-input';
import { shouldDeselectOnBridgeEscape } from './board-selection.mjs';
import { projectSlugFromLocation } from './project-path.mjs';

export function useCanvasLiveRuntime({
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
  const sceneBoardIds = useMemo(() => new Set(scene.boards.map(board => board.id)), [scene.boards]);
  const policy = runtime?.policy.liveBudget;
  const ceiling = capacity(navigator, policy);
  const [live, setLive] = useState(() => new Map());
  const scheduler = useRef(null);
  const schedulerLimitRef = useRef(0);
  const wake = useRef(null);
  const throttledRef = useRef(false);
  const hasParkedRef = useRef(false);
  const snapVersionRef = useRef(0);
  const updateLiveRef = useRef(null);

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
      setLive(previous => (previous.size ? new Map() : previous));
      return;
    }
    if (!active) {
      scheduler.current = null;
      throttledRef.current = false;
      hasParkedRef.current = false;
      setLive(previous => pauseLiveDisplays({ previous, sceneBoardIds, sources }));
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
      settled: id => Boolean(bridges?.get?.(id)?.settled),
      snapshotRevision: id => bridges?.snapshotRevision?.(id) ?? 0,
      hasSnapshot: id => Boolean(bridges?.hasSnapshot?.(id) || model?.boards?.get(id)?.poster),
      hasGoodSnapshot: id => Boolean(bridges?.hasGoodSnapshot?.(id) || model?.boards?.get(id)?.poster),
      hasFreshSnapshot: id => Boolean(bridges?.hasFreshSnapshot?.(id) || model?.boards?.get(id)?.poster),
    }, now);
    throttledRef.current = Boolean(throttled);
    hasParkedRef.current = [...next].some(([id, display]) => display === 'warm' && !sceneBoardIds.has(id));
    if (Number.isFinite(deadline)) wake.current = setTimeout(() => updateLiveRef.current(), Math.ceil(deadline - now));
    setLive(previous => (previous.size === next.size && [...next].every(([id, display]) => previous.get(id) === display) ? previous : next));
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

export function useCanvasBridgeSubscriptions({
  active,
  bridges,
  area,
  sceneRef,
  selectedListRef,
  zoomToolRef,
  flowLinksRef,
  gesture,
  canvasBridgeRef,
}) {
  useEffect(() => {
    if (!active) return;
    return subscribeAllBridgeInspections(bridges, (boardId, frame, message) => {
      const current = canvasBridgeRef.current;
      const viewport = area.current;
      if (!current || !viewport || !sceneRef.current.boards.some(board => board.id === boardId)) return;
      if (message.type === BRIDGE_PAGE_TYPES.SHORTCUT && ['zoom-fit', 'zoom-in', 'zoom-out'].includes(message.key)) {
        current.runZoomCommand(message.key);
      } else if (message.type === BRIDGE_PAGE_TYPES.SHORTCUT && (message.key === 'z' || message.key === 'z-up')) {
        if (message.key === 'z') {
          viewport.focus?.({ preventScroll: true });
          zoomToolRef.current?.handleBridgeKeyDown();
        } else {
          zoomToolRef.current?.handleBridgeKeyUp();
        }
      } else if (message.type === BRIDGE_PAGE_TYPES.SHORTCUT && message.key === 'escape' &&
          shouldDeselectOnBridgeEscape({
            mode: current.mode,
            inspectedBoardId: current.inspectedBoardId,
            hasOpenDialog: Boolean(document.querySelector('dialog[open]')),
            selectedCount: selectedListRef.current.length,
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
        current.zoomAt(previous => previous * factor, sanitized.x - rect.left, sanitized.y - rect.top, sanitized.dx, sanitized.dy);
      } else if (message.type === BRIDGE_PAGE_TYPES.FOLLOW_LINK && typeof message.edgeId === 'string') {
        if (current.mode !== 'preview' || viewport.hasAttribute('data-space-pan')) return;
        flowLinksRef.current?.setHoveredAnchorLinkId(null);
        const edge = current.edges.find(item => item.id === message.edgeId && item.from === boardId);
        if (edge) (flowLinksRef.current ? flowLinksRef.current.triggerLinkFollow({ linkId: edge.id, targetBoardId: edge.to }) : current.follow(edge.to));
      } else if (message.type === BRIDGE_PAGE_TYPES.LINK_ANCHOR_HOVER) {
        const nextId = current.mode === 'preview' && typeof message.edgeId === 'string' && message.edgeId ? message.edgeId : null;
        flowLinksRef.current?.setHoveredAnchorLinkId(nextId);
      } else if (message.type === BRIDGE_PAGE_TYPES.SPACE && typeof message.active === 'boolean') {
        if (message.active) {
          current.setSpacePan(true, frame);
        } else {
          const keep = message.reason === 'blur' && document.hasFocus?.() &&
            (document.activeElement === viewport || Boolean(gesture.current?.space));
          if (!keep) current.setSpacePan(false);
        }
      }
    });
  }, [active, bridges, area, sceneRef, selectedListRef, zoomToolRef, flowLinksRef, gesture, canvasBridgeRef]);
}

export function useCanvasViewportObserver({ active, mobile, area, behavior, fitView, updateLive }) {
  const fitRef = useRef(fitView);
  const measured = useRef(null);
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

export function useCanvasCameraActions({ area, adapter, behavior, clusterZoom, fitCeiling, fitView, stopCamera, zoomStep }) {
  const zoomAt = useCallback((resolveZoom, x, y, dx = 0, dy = 0) => {
    behavior.current = 'free';
    const previous = adapter.getCamera();
    const s = Math.min(5, Math.max(0.02, resolveZoom(previous.s)));
    adapter.setCamera({
      x: previous.x + x / previous.s - (x + dx) / s,
      y: previous.y + y / previous.s - (y + dy) / s,
      s,
    });
  }, [adapter, behavior]);

  const zoomAroundCenter = useCallback(resolveZoom => {
    stopCamera();
    const { local } = measureViewport(area.current);
    zoomAt(resolveZoom, (local.left + local.right) / 2, (local.top + local.bottom) / 2);
  }, [area, stopCamera, zoomAt]);

  const runZoomCommand = useCallback(action => {
    if (action === 'zoom-fit') {
      stopCamera();
      fitCeiling.current = 0.9;
      fitView('fit', undefined, true);
    } else if (action === 'zoom-out') zoomAroundCenter(previous => previous / zoomStep);
    else if (action === 'zoom-in') zoomAroundCenter(previous => previous * zoomStep);
  }, [fitCeiling, fitView, stopCamera, zoomAroundCenter, zoomStep]);

  return { zoomAt, zoomAroundCenter, runZoomCommand };
}
