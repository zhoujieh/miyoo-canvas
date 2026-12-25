import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { createPortal } from 'react-dom';
import { BoardContext } from '../board/board-context';
import { CanvasAnnotations } from '../review/canvas-review';
import { CanvasToolbar } from './canvas-toolbar';
import { useGuides } from './canvas-guides';
import { useBoardDrag } from './use-board-drag';
import { broadcastBridgeCommand, useCanvasViewportInput } from './use-canvas-viewport-input';
import { sanitizeCanvasZoomMessage, subscribeAllBridgeInspections } from '../board/board-bridge';
import { FlowScene, clampZoom, useFlowAdapter } from '../flow/flow-adapter';
import { useFlowLinks } from '../flow/use-flow-links';
import { dispatchCanvasDeleteKeydown } from '../review/review-tools';
import { useCanvasZoomTool } from './use-canvas-zoom-tool';
import { elementsInMarquee, mergePaintedScene, resolveEffectiveSelection, resolveTextToolbar } from './free-elements-model.mjs';
import { useFreeElements } from './use-free-elements';
import { useBoardResize } from './use-board-resize';
import { useSections } from './use-sections';
import { FreeTextToolbar } from './free-text-toolbar';
import { createLiveScheduler, MAX_UNBOUND_TOTAL, PUBLIC_MAX_UNBOUND_TOTAL } from '../board/live-scheduler.mjs';
import { capacity } from '../board/live-budget.mjs';
import { buildAllBoardSources, buildBoardOrderIndex, collectParkedBoards, pauseLiveDisplays } from '../board/live-pool.mjs';
import { CanvasStatusActions } from '../workspace/status-bar';
import { measureViewport, viewportObstacle } from '../workspace/viewport-insets.mjs';
import { AgentCursorsLayer, useAgentElementBoxes } from '../agents/agent-cursors';
import { agentInScene, deriveAgentCursors, noAgents } from '../agents/agent-presence';
import { animateCamera, reducedMotion } from '../ui/motion';
import { SCENE_FIT_CEILING, applySceneSwitchCamera, defaultCamera, fitSceneCamera, resolveSceneMountCamera, titleGeometry } from './camera-session.mjs';
import { canvasAnchorStore } from './canvas-anchor-store.mjs';
import { canvasCameraStore } from './canvas-camera-store.mjs';
import { applySelectAll } from './top-level-selection.mjs';
import { finishMarqueeGesture, marqueeRect, mergeMarqueeSelection, normalizeSelection, resolveMarqueeHits, sameSelection, screenRectToWorld, shouldDeselectOnBridgeEscape, shouldRecaptureMarquee } from './board-selection.mjs';
import { canvasDensity, shouldHideBoardTitles } from '../ui/panel-state.mjs';
import { projectSlugFromLocation } from './project-path.mjs';
import { EmptyState } from '../ui';

export { dispatchCanvasDeleteKeydown };

const zoomStep = 1.25;
const fit = (view, entries, ceiling) => fitSceneCamera(view, entries, ceiling, clampZoom);

export function Canvas({ data, model, onChooseScene, scene, selected, inspectedBoardId, onSelect, onInspectBoard, onUnbridgedEditAttempt, onDeleteSelected, active, overlays, onToggleOverlays, scope, cameraSession, initialView, cameraOrigin, title,
  mode, onMode, review, bridges, runtime, previews = [], mobile, inspecting, boardFocus, isPublicReview = false,
  statusControls, history, propertyHistory = history, styleHistory, historyEngine = null, historyNotice = '', onHelp, agents = noAgents, connectedAgents = noAgents, derivedAgents = null, activeGlowBoardIds = null,
  changeItems = noAgents, changeBatches = noAgents, hasWakeableAgent = true, canCreateSession = false, directTargetAgent = null, directNeedsAgentPick = false, directLaunchContext = null, directAgents = noAgents, onSelectDirectTargetAgent = null, boardMoves, restoreCanvas, canMoveBoards,
  canWriteAnnotation = true, canCollaborateAgent = true, canManageScenarios = true,
  cameraControlRef, cameraStore = canvasCameraStore, anchorStore = canvasAnchorStore, worldPinLayer = null, changeItemsByAnnotationId, suppressedBoardIds = null, suppressEmptyState = false, onMarkVerified, onCompleteComment, onMarkHandled, onRefreshScene = null, refreshingScene = false, onRefreshAll = null, onExpandElement = null, expandingElement = false, onResumeInterruptedBoard = null, onFreeCanvasChat = null, agentTrigger = null, changeSheetTrigger = null }) {
  const selectedList = useMemo(() => normalizeSelection(
    Array.isArray(selected) ? selected : selected ? [selected] : [],
  ), [selected]);
  const selectedSet = useMemo(() => new Set(selectedList), [selectedList]);
  const primarySelected = selectedList.length === 1 ? selectedList[0] : null;
  const [marquee, setMarquee] = useState(null);
  const zoomToolRef = useRef(null);
  const selectedListRef = useRef(selectedList);
  selectedListRef.current = selectedList;
  const sceneRef = useRef(scene);
  sceneRef.current = scene;
  const modelRef = useRef(model);
  modelRef.current = model;
  const isFreeTextEditingRef = useRef(false);
  const onSelectAllRef = useRef(null);
  const onDeleteSelectedRef = useRef(onDeleteSelected);
  onDeleteSelectedRef.current = onDeleteSelected;
  const cursorAgents = useMemo(
    () => (derivedAgents ?? deriveAgentCursors({ presenceAgents: agents, connectedAgents, changeItems, changeBatches })),
    [derivedAgents, agents, connectedAgents, changeItems, changeBatches],
  );
  const sceneAgents = useMemo(() => {
    if (!canCollaborateAgent) return noAgents;
    const visible = cursorAgents.filter(agent => agentInScene(agent, scene));
    return visible.length ? visible : noAgents;
  }, [canCollaborateAgent, cursorAgents, scene]);
  const resolvedGlowBoardIds = useMemo(() => {
    if (!canCollaborateAgent) return noAgents;
    if (Array.isArray(activeGlowBoardIds)) return activeGlowBoardIds;
    if (activeGlowBoardIds instanceof Set) return [...activeGlowBoardIds];
    return null;
  }, [canCollaborateAgent, activeGlowBoardIds]);
  const area = useRef(null);
  const elementBoxes = useAgentElementBoxes({ agents: sceneAgents, scene, bridges, planeRef: area });
  const gesture = useRef(null);
  const lastPointer = useRef(null);
  const [pointer, setPointer] = useState(null);
  const guidePaint = useRef(null);
  const clusterZoom = useRef(0);
  const spacePanRef = useRef(false);
  const [spacePanning, setSpacePanning] = useState(false);
  const hostPickRef = useRef(false);
  const [hostPick, setHostPickState] = useState(false);
  const stopCamera = useCallback(() => {
    cancelAnimationFrame(clusterZoom.current);
    sceneEntering.current = false;
    area.current?.removeAttribute('data-camera-moving');
  }, []);
  const setSpacePan = useCallback((next, sourceFrame = null) => {
    const viewport = area.current;
    const activeSpace = Boolean(next);
    if (activeSpace) {
      setPointer(null);
      setMarquee(null);
      zoomToolRef.current?.cancelBox();
      if (gesture.current?.kind === 'marquee' || gesture.current?.kind === 'zoom') {
        const prevId = gesture.current.id;
        gesture.current = null;
        if (viewport?.hasPointerCapture(prevId)) viewport.releasePointerCapture(prevId);
      }
      viewport?.setAttribute('data-space-pan', '');
    } else {
      viewport?.removeAttribute('data-space-pan');
    }
    if (spacePanRef.current === activeSpace && !sourceFrame) return;
    spacePanRef.current = activeSpace;
    setSpacePanning(activeSpace);
    broadcastBridgeCommand(bridges, BRIDGE_COMMANDS.CANVAS_SPACE, { active: activeSpace }, activeSpace ? sourceFrame : null);
  }, [bridges]);
  const setHostPick = useCallback(next => {
    const activePick = Boolean(next);
    if (hostPickRef.current === activePick) return;
    hostPickRef.current = activePick;
    setHostPickState(activePick);
    broadcastBridgeCommand(bridges, BRIDGE_COMMANDS.CANVAS_PICK, { active: activePick });
  }, [bridges]);
  useEffect(() => {
    if (!active || mode !== 'preview') {
      setHostPick(false);
      setMarquee(null);
      if (gesture.current?.kind === 'marquee') gesture.current = null;
    }
  }, [active, mode, setHostPick]);
  const suppressBoardClick = useRef(false);
  const restore = useRef(restoreCanvas);
  restore.current = restoreCanvas;
  const [preview, setPreview] = useState(null);
  const [elementPreview, setElementPreview] = useState(null);
  const [sectionGuides, setSectionGuides] = useState(null);
  useLayoutEffect(() => stopCamera, [stopCamera]);
  useLayoutEffect(() => {
    if (!active) {
      stopCamera();
      cameraStore.setMoving(false);
      setSpacePan(false);
    }
  }, [active, stopCamera, cameraStore, setSpacePan]);
  const [saved] = useState(() => cameraSession.view(scene.id));
  const [destination] = useState(() => {
    if (saved) return { x: -saved.x / saved.zoom, y: -saved.y / saved.zoom, s: saved.zoom };
    if (initialView && (initialView.x || initialView.y)) {
      return { x: initialView.x ?? 0, y: initialView.y ?? 0, s: clampZoom(initialView.zoom ?? 0.6) };
    }
    return defaultCamera;
  });
  const enteringScene = Boolean(cameraOrigin && (!cameraOrigin.sceneId || cameraOrigin.sceneId === scene.id));
  const sceneEntering = useRef(false);
  const fitCeiling = useRef(enteringScene ? SCENE_FIT_CEILING : clampZoom(initialView?.zoom ?? SCENE_FIT_CEILING));
  const [initialCamera] = useState(() => resolveSceneMountCamera({
    enteringScene, destination, scene, boardFocus, reduced: reducedMotion(), clamp: clampZoom,
  }));
  const behavior = useRef((!enteringScene && destination !== defaultCamera) || enteringScene ? 'free' : 'fit');
  const [zoomTier, setZoomTier] = useState(() => ({
    density: canvasDensity(initialCamera.s),
    hideTitles: shouldHideBoardTitles(initialCamera.s),
  }));
  const zoomTierRef = useRef(zoomTier);
  zoomTierRef.current = zoomTier;
  const camera = useRef({ x: -initialCamera.x * initialCamera.s, y: -initialCamera.y * initialCamera.s, zoom: initialCamera.s });
  useLayoutEffect(() => {
    const plane = area.current;
    if (!plane) return undefined;
    cameraStore.bindPlane(plane);
    cameraStore.update(camera.current, { plane, moving: false });
    return () => {
      cameraStore.setMoving(false);
      cameraStore.unbindPlane(plane);
    };
  }, [cameraStore]);
  const sources = useMemo(() => buildAllBoardSources({ model, scene, runtime, previews }), [model, scene, runtime, previews]);
  const sceneBoardIds = useMemo(() => new Set(scene.boards.map(board => board.id)), [scene.boards]);
  const policy = runtime?.policy.liveBudget;
  const ceiling = capacity(navigator, policy);
  const [live, setLive] = useState(() => new Map());
  const scheduler = useRef(null), schedulerLimitRef = useRef(0);
  const wake = useRef(null), throttledRef = useRef(false), hasParkedRef = useRef(false), snapVersionRef = useRef(0), updateLiveRef = useRef(null);
  const drafts = styleHistory?.drafts;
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
      scheduler.current = null; throttledRef.current = false; hasParkedRef.current = false;
      setLive(previous => previous.size ? new Map() : previous);
      return;
    }
    if (!active) {
      scheduler.current = null; throttledRef.current = false; hasParkedRef.current = false;
      // 切离画布标签时释放实时与后台停泊 iframe 预算（P5a/style-handoff 契约），已加载板退回快照占位而不触发后台请求。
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
      sceneId: scene.id, boards: scene.boards, allBoards: model?.boards, sources, full, local, view: camera.current,
      selection: primarySelected, drafts, budget: { areaRatio: policy?.areaRatio, maxFrames: ceiling },
      settled: id => Boolean(bridges?.get?.(id)?.settled),
      snapshotRevision: id => bridges?.snapshotRevision?.(id) ?? 0,
      hasSnapshot: id => Boolean(bridges?.hasSnapshot?.(id) || model?.boards?.get(id)?.poster),
      hasGoodSnapshot: id => Boolean(bridges?.hasGoodSnapshot?.(id) || model?.boards?.get(id)?.poster),
      hasFreshSnapshot: id => Boolean(bridges?.hasFreshSnapshot?.(id) || model?.boards?.get(id)?.poster),
    }, now);
    throttledRef.current = Boolean(throttled);
    hasParkedRef.current = [...next].some(([id, display]) => display === 'warm' && !sceneBoardIds.has(id));
    if (Number.isFinite(deadline)) wake.current = setTimeout(() => updateLiveRef.current(), Math.ceil(deadline - now));
    setLive(previous => previous.size === next.size && [...next].every(([id, display]) => previous.get(id) === display) ? previous : next);
  }, [active, bridges, ceiling, model, policy?.areaRatio, scene, sceneBoardIds, primarySelected, sources, drafts]);
  const parkedBoards = useMemo(() => collectParkedBoards({ scene, live, allBoards: model?.boards }), [scene, live, model]);
  const boardOrder = useMemo(() => buildBoardOrderIndex({ allBoards: model?.boards, sceneBoards: scene.boards }), [model, scene.boards]);
  useLayoutEffect(() => { updateLiveRef.current = updateLive; }, [updateLive]);
  const adapter = useFlowAdapter(initialCamera, viewport => {
    if (!area.current) return;
    camera.current = viewport;
    const title = titleGeometry(viewport.zoom);
    const style = area.current.style;
    style.setProperty('--board-title-scale', title.scale);
    style.setProperty('--canvas-caption-gap', title.height + Math.max(8, 12 * viewport.zoom) + 'px');
    style.setProperty('--canvas-highlight-width', Math.max(0.9, 1.25 * viewport.zoom) + 'px');
    style.setProperty('--board-outline-width', Math.max(0.9, 1.25 * viewport.zoom) / viewport.zoom + 'px');
    style.setProperty('--board-outline-idle', 1 / viewport.zoom + 'px');
    style.setProperty('--grid-x', (viewport.x % 18 + 18) % 18 + 'px');
    style.setProperty('--grid-y', (viewport.y % 18 + 18) % 18 + 'px');
    const nextDensity = canvasDensity(viewport.zoom);
    const nextHideTitles = shouldHideBoardTitles(viewport.zoom);
    if (area.current.dataset.density !== nextDensity) area.current.dataset.density = nextDensity;
    area.current.toggleAttribute('data-board-titles-hidden', nextHideTitles);
    if (zoomTierRef.current.density !== nextDensity || zoomTierRef.current.hideTitles !== nextHideTitles) {
      const nextTier = { density: nextDensity, hideTitles: nextHideTitles };
      zoomTierRef.current = nextTier;
      setZoomTier(nextTier);
    }
    updateLiveRef.current?.();
    guidePaint.current?.();
    if (!sceneEntering.current) cameraSession.update(sceneRef.current.id, viewport);
  }, { planeRef: area, cameraStore });
  const guides = useGuides({ scope, scene: scene.id, camera, area, overlaysVisible: overlays, alignment: preview?.alignment ?? elementPreview?.alignment ?? sectionGuides?.alignment, spacing: preview?.spacing ?? elementPreview?.spacing ?? sectionGuides?.spacing, historyEngine });
  const guidesRef = useRef(guides);
  guidesRef.current = guides;
  useLayoutEffect(() => { guidePaint.current = guides.paint; }, [guides.paint]);

  const fitView = useCallback((which, id = primarySelected, animate = false, onComplete) => {
    const target = scene.boards.find(board => board.id === id) ?? scene.boards[0];
    const focus = which === 'focus' && Boolean(target);
    behavior.current = focus ? 'focus' : 'fit';
    const next = fit(area.current, focus ? [target] : [...scene.boards, ...scene.captions], focus ? 1 : fitCeiling.current);
    const prev = adapter.getCamera();
    if (!animate || (Math.abs(prev.x - next.x) < 0.5 && Math.abs(prev.y - next.y) < 0.5 && Math.abs(prev.s - next.s) < 0.001)) return (adapter.setCamera(next), onComplete?.());
    behavior.current = 'free';
    animateCamera(adapter, next, clusterZoom, area.current, () => { behavior.current = focus ? 'focus' : 'fit'; onComplete?.(); });
  }, [adapter, scene, primarySelected]);

  const prevSceneIdRef = useRef(scene.id);
  useLayoutEffect(() => {
    const switched = prevSceneIdRef.current !== scene.id;
    prevSceneIdRef.current = scene.id;
    if (switched) {
      stopCamera(); setSpacePan(false);
      setMarquee(null); zoomToolRef.current?.resetForScene(); setPreview(null); setElementPreview(null); setSectionGuides(null); setPointer(null);
      gesture.current = null;
      if (boardGesture.current) { clearTimeout(boardGesture.current.timer); cancelAnimationFrame(boardGesture.current.frame); boardGesture.current = null; area.current?.removeAttribute('data-board-press'); }
    }
    if (!switched && !enteringScene) return;
    applySceneSwitchCamera({
      plane: area.current, scene, enteringScene, boardFocus, reduced: reducedMotion(), clamp: clampZoom,
      adapter, animateCamera, frameRef: clusterZoom, behaviorRef: behavior,
      fitCeilingRef: fitCeiling, sceneEnteringRef: sceneEntering, cameraSession,
    });
  }, [scene.id]);
  useLayoutEffect(() => {
    snapVersionRef.current = bridges?.snapshotStateVersion?.() ?? 0;
    updateLive();
    const unsub = active && bridges?.subscribe ? bridges.subscribe(() => {
      const nextSnapVersion = bridges?.snapshotStateVersion?.() ?? 0;
      const snapChanged = nextSnapVersion !== snapVersionRef.current;
      snapVersionRef.current = nextSnapVersion;
      if (throttledRef.current || hasParkedRef.current || snapChanged) updateLiveRef.current?.();
    }) : null;
    return () => { clearTimeout(wake.current); unsub?.(); };
  }, [active, bridges, updateLive]);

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
  }, [active, mobile, updateLive]);

  const zoomAt = useCallback((resolveZoom, x, y, dx = 0, dy = 0) => {
    behavior.current = 'free';
    const previous = adapter.getCamera();
    const s = clampZoom(resolveZoom(previous.s));
    adapter.setCamera({
      x: previous.x + x / previous.s - (x + dx) / s,
      y: previous.y + y / previous.s - (y + dy) / s,
      s,
    });
  }, [adapter]);
  const zoomAroundCenter = useCallback(resolveZoom => {
    stopCamera();
    const { local, full } = measureViewport(area.current);
    zoomAt(resolveZoom, (local.left + local.right) / 2, (local.top + local.bottom) / 2);
  }, [zoomAt]);

  function expandCluster({ x, y }) {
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
  }

  const runZoomCommand = useCallback(action => {
    if (action === 'zoom-fit') {
      stopCamera();
      fitCeiling.current = 0.9;
      fitView('fit', undefined, true);
    } else if (action === 'zoom-out') zoomAroundCenter(previous => previous / zoomStep);
    else if (action === 'zoom-in') zoomAroundCenter(previous => previous * zoomStep);
  }, [fitView, zoomAroundCenter]);

  const selectedFrame = live.get(primarySelected) === 'live' ? bridges.get(primarySelected) : null;
  const selectedDocument = selectedFrame?.documentKey;

  const freeRef = useRef(null);
  const select = useCallback((id, user = true, options) => {
    behavior.current = 'free';
    if (user) flowLinksRef.current?.clearLinkSelection();
    const draftId = freeRef.current?.draftElement?.id;
    if (draftId) {
      const keepsDraft = Array.isArray(id) ? id.includes(draftId) : id === draftId;
      if (!keepsDraft) freeRef.current?.clearDraftSelection?.();
    }
    onSelect(id, user, options);
  }, [onSelect]);
  const free = useFreeElements({ active, data, scene, model, mode, onMode, area, adapter, lastPointer, history, boardMoves, selectedList, selectedSet, suppressBoardClick, onSelect: select, onElementPreview: setElementPreview, canEditCanvas: Boolean(canMoveBoards) });
  freeRef.current = free;
  isFreeTextEditingRef.current = Boolean(free.editingElementId);
  const sections = useSections({ active, data, model, scene, elements: free.geometryScene.elements, mode, onMode, area, camera, adapter, canMoveBoards, selectedList, boardPreview: preview, boardMoves, propertyHistory, suppressBoardClick, onSelect: select, onInspectSection: onInspectBoard, onStopCamera: stopCamera, onSectionGuides: setSectionGuides });
  const sectionsRef = useRef(sections);
  sectionsRef.current = sections;
  const boardResize = useBoardResize({ active, data, model, scene, mode, area, camera, canMoveBoards, propertyHistory, suppressBoardClick, onPreview: setPreview, onStopCamera: stopCamera });
  const boardResizeRef = useRef(boardResize);
  boardResizeRef.current = boardResize;
  const boardDrag = useBoardDrag({ active, data, model, scene, elements: free.geometryScene.elements, area, camera, behavior, canMoveBoards, selectedList, selectedSet, boardMoves, sections, suppressBoardClick, onPreview: setPreview, onStopCamera: stopCamera });
  const boardDragRef = useRef(boardDrag);
  boardDragRef.current = boardDrag;
  const { gestureRef: boardGesture, startBoardDrag, startBoardSwap, moveBoardDrag, stopBoardDrag, dropBoard } = boardDrag;
  const follow = useCallback((id, animate, onComplete) => {
    stopCamera();
    select(id, false);
    fitView('focus', id, animate ?? true, onComplete);
  }, [select, fitView]);
  const selectedBoardIds = useMemo(() => new Set(selectedList.filter(id => scene.boards.some(b => b.id === id))), [scene.boards, selectedList]);
  const flowLinks = useFlowLinks({ active, scene, selectedBoardIds, area, cameraRef: camera, history: propertyHistory, onFollow: follow, canEditCanvas: Boolean(canMoveBoards) });
  const flowLinksRef = useRef(flowLinks);
  flowLinksRef.current = flowLinks;

  const canvasBridgeRef = useRef(null);
  canvasBridgeRef.current = { mode, edges: scene.edges, runZoomCommand, zoomAt, stopCamera, follow, setSpacePan, select, inspectedBoardId };
  useEffect(() => {
    if (!active) return;
    return subscribeAllBridgeInspections(bridges, (boardId, frame, message) => {
      const current = canvasBridgeRef.current;
      const viewport = area.current;
      if (!current || !viewport || !sceneRef.current.boards.some(board => board.id === boardId)) return;
      if (message.type === BRIDGE_PAGE_TYPES.SHORTCUT && ['zoom-fit', 'zoom-in', 'zoom-out'].includes(message.key)) current.runZoomCommand(message.key);
      else if (message.type === BRIDGE_PAGE_TYPES.SHORTCUT && (message.key === 'z' || message.key === 'z-up')) {
        if (message.key === 'z') { viewport.focus?.({ preventScroll: true }); zoomToolRef.current?.handleBridgeKeyDown(); }
        else zoomToolRef.current?.handleBridgeKeyUp();
      } else if (message.type === BRIDGE_PAGE_TYPES.SHORTCUT && message.key === 'escape' &&
          shouldDeselectOnBridgeEscape({ mode: current.mode, inspectedBoardId: current.inspectedBoardId, hasOpenDialog: Boolean(document.querySelector('dialog[open]')), selectedCount: selectedListRef.current.length })) {
        current.select(null, true); viewport.focus?.({ preventScroll: true });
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
  }, [active, bridges]);

  const focused = useRef(null);
  useLayoutEffect(() => {
    if (boardFocus && focused.current !== boardFocus && scene.boards.some(board => board.id === boardFocus.id)) {
      focused.current = boardFocus;
      follow(boardFocus.id, boardFocus.animate);
    }
  }, [boardFocus, follow, scene]);

  const markerDraft = review.draft?.type === 'add' ? review.draft.id : null;
  const previousMarker = useRef(null);
  useLayoutEffect(() => {
    if (previousMarker.current && !markerDraft && previousMarker.current !== review.active) stopCamera();
    previousMarker.current = markerDraft;
    setPointer(null);
  }, [markerDraft, review.active, stopCamera]);

  const positionMarker = useCallback((dx, dy) => {
    stopCamera();
    behavior.current = 'free';
    if (!dx && !dy) return;
    const { x, y, s } = adapter.getCamera();
    animateCamera(adapter, { x: x - dx / s, y: y - dy / s, s }, clusterZoom, area.current);
  }, [adapter, stopCamera]);

  const pan = useCallback((dx, dy) => {
    stopCamera();
    behavior.current = 'free';
    const previous = adapter.getCamera();
    adapter.setCamera({ ...previous, x: previous.x - dx / previous.s, y: previous.y - dy / previous.s });
  }, [adapter]);

  useLayoutEffect(() => {
    setPointer(null);
    if (!active || mode !== 'comment') return;
    const clear = () => setPointer(null);
    window.addEventListener('blur', clear);
    const unsubscribe = selectedDocument && selectedFrame.subscribeInspection(message => {
      if (message.type !== BRIDGE_PAGE_TYPES.COMMENT_POINTER || bridges.get(primarySelected) !== selectedFrame ||
          selectedFrame.documentKey !== selectedDocument || (message.point && area.current?.hasAttribute('data-space-pan'))) return;
      if (message.point) setPointer({ ...message.point, frame: selectedDocument });
      else setPointer(previous => previous?.frame === selectedDocument ? null : previous);
    });
    return () => {
      window.removeEventListener('blur', clear);
      unsubscribe?.();
    };
  }, [active, mode, selectedFrame, selectedDocument, primarySelected, bridges]);

  useEffect(() => {
    if (!cameraControlRef) return;
    cameraControlRef.current = { pan, positionMarker };
    return () => {
      if (cameraControlRef.current?.pan === pan) cameraControlRef.current = null;
    };
  }, [cameraControlRef, pan, positionMarker]);

  onSelectAllRef.current = nextIds => applySelectAll({
    nextIds,
    currentIds: selectedListRef.current,
    sameSelection,
    clearDraftSelection: () => freeRef.current?.clearDraftSelection?.(),
    leaveReview: () => review.leave(),
    clearGuideSelection: () => guides.setSelected(null),
    clearLinkSelection: () => flowLinksRef.current?.clearLinkSelection(),
    select,
  });

  const zoomTool = useCanvasZoomTool({
    active, mode, onMode, area, adapter, behavior, clusterZoom, gesture,
    isFreeTextEditingRef, suppressBoardClick, setHostPick, stopCamera,
  });
  zoomToolRef.current = zoomTool;

  useCanvasViewportInput({
    active, area, bridges, canMoveBoards,
    canUndoRedo: Boolean(canMoveBoards || canWriteAnnotation || canManageScenarios),
    gesture, lastPointer,
    sectionsRef, boardResizeRef, boardDragRef, flowLinksRef, guidesRef,
    sceneRef, modelRef, selectedListRef, isFreeTextEditingRef, onSelectAllRef, onDeleteSelectedRef, restore,
    pan, runZoomCommand, setHostPick, setMarquee, setSpacePan, stopCamera, zoomAt, zoomToolRef,
  });

  function marqueeHits(start, end) {
    const box = marqueeRect(start, end);
    const worldBox = screenRectToWorld(box, camera.current);
    const startWorld = screenRectToWorld({ left: start.x, top: start.y, right: start.x, bottom: start.y }, camera.current);
    const heading = titleGeometry(camera.current.zoom).height / (camera.current.zoom || 1);
    const hits = resolveMarqueeHits({
      startWorld: { x: startWorld.left, y: startWorld.top },
      worldRect: worldBox,
      boards: scene.boards,
      captions: scene.captions,
      elementIds: elementsInMarquee(free.geometryScene.elements, worldBox),
      heading,
    });
    return { box, hits };
  }

  function beginPan(event) {
    suppressBoardClick.current = false;
    if (mode === 'comment') setPointer(null);
    const space = area.current.hasAttribute('data-space-pan');
    if (zoomTool.handlePointerDown(event, space)) return;
    if (free.handlePointerDown(event, space)) return;
    if (boardResize.handlePointerDown(event, space)) return;
    if (sections.handlePointerDown(event, space)) return;
    const swapHandle = event.target.closest('[data-board-swap-handle]');
    if (swapHandle && !space) { startBoardSwap(event, swapHandle); return; }
    const handle = event.target.closest('[data-board-move-handle]');
    if (handle && !space) { startBoardDrag(event, handle); return; }
    if (!event.isPrimary || event.button !== 0 || event.target.closest('[data-canvas-controls]') ||
        (!space && event.target.closest('button,a,input,textarea,select,[contenteditable],[data-board-surface],[data-guide-id],.flow-link-hit'))) return;
    if (space) event.preventDefault();
    if (review.draft?.type === 'add') stopCamera();
    if (mode === 'preview' && !space) {
      const rect = area.current.getBoundingClientRect();
      const start = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      gesture.current = {
        id: event.pointerId,
        kind: 'marquee',
        additive: event.shiftKey,
        baseSelection: selectedList,
        start,
        current: start,
        moved: false,
        blank: true,
      };
    } else {
      gesture.current = { id: event.pointerId, kind: 'pan', x: event.clientX, y: event.clientY, moved: false, blank: !space, space };
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
  }
  function movePan(event) {
    if (zoomTool.handlePointerMove(event)) return;
    const previous = gesture.current;
    if (!previous || previous.id !== event.pointerId) return;
    if (previous.kind === 'marquee') {
      const rect = area.current.getBoundingClientRect();
      const current = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      if (!previous.moved && Math.hypot(current.x - previous.start.x, current.y - previous.start.y) < 4) return;
      previous.moved = true;
      previous.current = current;
      const { box, hits } = marqueeHits(previous.start, current);
      const selection = mergeMarqueeSelection(previous.baseSelection, hits, { additive: previous.additive });
      setMarquee({ box, selection });
      return;
    }
    const dx = event.clientX - previous.x, dy = event.clientY - previous.y;
    if (!previous.moved && Math.hypot(dx, dy) < 4) return;
    gesture.current = { ...previous, x: event.clientX, y: event.clientY, moved: true };
    pan(dx, dy);
  }
  function endPan(event, options = {}) {
    const previous = gesture.current;
    if (previous?.id !== event.pointerId) return;
    gesture.current = null;
    if (previous.kind === 'zoom') {
      zoomTool.handlePointerEnd(previous, event, options);
      return;
    }
    if (previous.kind === 'marquee') {
      setMarquee(null);
      finishMarqueeGesture({
        previous,
        event,
        rect: area.current.getBoundingClientRect(),
        lostCapture: Boolean(options?.lostCapture),
        marqueeHits,
        suppressBoardClick,
        onCommit: nextSelection => {
          freeRef.current?.clearDraftSelection?.();
          review.leave();
          guides.setSelected(null);
          onSelect(nextSelection, true);
        },
        onClear: () => {
          freeRef.current?.clearDraftSelection?.();
          review.leave();
          onSelect(null);
          guides.setSelected(null);
          flowLinksRef.current?.clearLinkSelection();
        },
      });
      return;
    }
    if (previous.blank && !previous.moved) {
      if (mode === 'comment' && canCollaborateAgent && !isPublicReview && !previous.space && onFreeCanvasChat) {
        setPointer(null);
        const worldPoint = sections.clientToWorld(event.clientX, event.clientY);
        onFreeCanvasChat({
          worldPoint,
          clientPoint: { x: event.clientX, y: event.clientY },
        });
        return;
      }
      freeRef.current?.clearDraftSelection?.();
      review.leave();
      onSelect(null);
      guides.setSelected(null);
      flowLinksRef.current?.clearLinkSelection();
    }
  }

  function addAnnotation(board, point) {
    if (area.current.hasAttribute('data-space-pan')) return;
    setPointer(null);
    behavior.current = 'free';
    review.add(board, point);
  }

  const paintedScene = useMemo(() => sections.applyPreview(mergePaintedScene(free.geometryScene, preview, free.draftElement, elementPreview), preview?.sectionPreview ?? elementPreview?.sectionPreview ?? null), [sections, free.geometryScene, preview, free.draftElement, elementPreview]);
  useLayoutEffect(() => {
    if (active) anchorStore?.syncScene?.({ scene: paintedScene, model, layout: data?.layout });
  }, [active, anchorStore, paintedScene, model, data?.layout]);
  const activeSelectedList = useMemo(() => resolveEffectiveSelection({ selectedList, draftId: free.draftElement?.id, draftSelected: free.draftSelected }), [selectedList, free.draftElement?.id, free.draftSelected]);
  const { ids: toolbarTextIds, fontSize: toolbarFontSize, hasFixedWidth: toolbarHasFixedWidth } = useMemo(() => resolveTextToolbar({ active, selectedList: activeSelectedList, elements: paintedScene.elements, draftId: free.draftElement?.id, editingId: free.editingElementId }), [active, activeSelectedList, paintedScene.elements, free.draftElement, free.editingElementId]);
  const effectiveSelected = useMemo(() => resolveEffectiveSelection({ selectedList: activeSelectedList, marqueeSelection: marquee?.selection ?? null, sectionDrawIds: sections.drawPreview?.capturedIds ?? null }), [activeSelectedList, marquee, sections.drawPreview]);
  const activeNotice = historyNotice || boardMoves.notice || free.pasteNotice || sections.notice || (!inspectedBoardId && propertyHistory?.notice);
  const isSectionNotice = !historyNotice && !boardMoves.notice && !free.pasteNotice && (sections.notice || (!inspectedBoardId && propertyHistory?.notice));

  return <>
    <section ref={area} className="canvas-plane" tabIndex={-1} aria-label={title + ' · 场景画布'} data-mode={mode}
      data-zoom-out={mode === 'zoom' && zoomTool.zoomOutMod ? '' : undefined}
      data-marker-cursor={Boolean(active && mode === 'comment' && pointer && !pointer.frame) || undefined}
      data-density={zoomTier.density} data-board-titles-hidden={zoomTier.hideTitles || undefined}
      data-marquee={Boolean(marquee) || undefined}
      data-board-move-enabled={canMoveBoards || undefined} data-board-moving={preview?.moving || elementPreview?.hasBoards || sections.hasMovingBoards || undefined}
      data-board-swapping={preview?.swapping || undefined}
      onPointerDown={beginPan} onPointerMove={event => {
        free.moveElementGesture(event); boardResize.handlePointerMove(event); sections.handlePointerMove(event); moveBoardDrag(event); guides.move(event); movePan(event);
        if (mode === 'comment') {
          const overInteractiveControl = Boolean(event.target.closest?.('[data-canvas-controls], .board-heading, .board-title-actions, .section-title-capsule, .canvas-guide, .companion-entry-portal, .unified-pin-layer, .canvas-pin-layer, .canvas-inline-surface, button:not(.board-hit-target), a, input, textarea, select, [contenteditable], [role="dialog"], [role="menu"]'));
          const canFreeChatPointer = Boolean(canCollaborateAgent && !isPublicReview && onFreeCanvasChat && !overInteractiveControl);
          if ((event.target.closest?.('.board-hit-target') || canFreeChatPointer) && !event.buttons &&
              event.pointerType !== 'touch' && !area.current.hasAttribute('data-space-pan')) {
            setPointer({ x: event.clientX, y: event.clientY });
          } else setPointer(null);
        }
      }}
      onPointerLeave={() => { if (mode === 'comment') setPointer(null); }}
      onPointerUp={event => { void free.endElementGesture(event); void boardResize.handlePointerUp(event); void sections.handlePointerUp(event); void dropBoard(event); guides.end(event); endPan(event); }}
      onPointerCancel={event => {
        free.stopElementGesture(); boardResize.stopGesture(); sections.stopGesture();
        if (boardGesture.current?.id === event.pointerId) stopBoardDrag();
        if (gesture.current?.id === event.pointerId) { const kind = gesture.current.kind; gesture.current = null; setMarquee(null); if (kind === 'zoom') zoomToolRef.current?.cancelBox(); }
      }}
      onClickCapture={event => {
        if (!event.detail || !suppressBoardClick.current) return;
        suppressBoardClick.current = false;
        event.preventDefault();
        event.stopPropagation();
      }}
      onContextMenuCapture={event => {
        if (!boardGesture.current?.touch) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onLostPointerCapture={event => {
        if (event.target === area.current) {
          const board = boardGesture.current;
          // 鼠标仍按着时捕获被意外释放：重新捕获继续手势。
          if (event.buttons !== 0 && ((board?.id === event.pointerId && board.dragging) || (gesture.current?.kind === 'zoom' && gesture.current.id === event.pointerId) || shouldRecaptureMarquee(gesture.current, event.pointerId, event.buttons) || free.recapture(event.pointerId) || boardResize.isRecapturable(event.pointerId) || sections.isRecapturable(event.pointerId))) {
            try { area.current.setPointerCapture(event.pointerId); } catch { /* 指针已失效 */ }
            return;
          }
          // 松手时 lostpointercapture 可能先于 pointerup（pointerup 落在 iframe 上）：在此按合法抬起点落位，随后的 pointerup 即被忽略。
          if (event.buttons === 0) { void free.endElementGesture(event); void boardResize.handlePointerUp(event); void sections.handlePointerUp(event, { lostCapture: true }); void dropBoard(event); endPan(event, { lostCapture: true }); } else { free.stopElementGesture(); boardResize.stopGesture(); sections.stopGesture(); if (board?.id === event.pointerId) stopBoardDrag(); }
        }
        guides.end(event);
        if (gesture.current?.id === event.pointerId) { const kind = gesture.current.kind; gesture.current = null; setMarquee(null); if (kind === 'zoom') zoomToolRef.current?.cancelBox(); }
      }}>
      <BoardContext area={area} guides={guides} bridges={bridges} sources={sources} data={data} runtime={runtime} propertyHistory={propertyHistory} canManageScenarios={canManageScenarios} onFocusBoard={follow} onRefreshScene={onRefreshScene} refreshingScene={refreshingScene} onRefreshAll={onRefreshAll} onExpandElement={canMoveBoards ? onExpandElement : null} expandingElement={expandingElement} selectedBoardIds={[...selectedBoardIds]} selectedBoardCount={selectedBoardIds.size} onCreateGroup={canMoveBoards ? (opts => { void sections.createGroup(opts?.clientX != null ? { boardIds: [], worldPoint: sections.clientToWorld(opts.clientX, opts.clientY) } : { boardIds: opts?.boardIds ?? null }); }) : null} onAutoArrange={canMoveBoards ? (scope => { void sections.autoArrange(scope); }) : null} onDeleteBoards={canMoveBoards ? (ids => { void onDeleteSelected?.(ids); }) : null} onInspectSection={canMoveBoards ? onInspectBoard : null} onDissolveSection={canMoveBoards ? (id => { void sections.dissolveGroup(id); }) : null} onDeleteSection={canMoveBoards ? (id => { void sections.deleteGroup(id); }) : null}>
        <div className="canvas-grid" aria-hidden="true" />
        <FlowScene adapter={adapter} scene={paintedScene} active={active} canMoveBoards={canMoveBoards} moving={preview?.moving ? (preview.activeId ?? preview.ids ?? preview.id) : (elementPreview?.moving ? elementPreview.ids : sections.movingIds)} movingSectionId={sections.movingSectionId ?? preview?.sectionIds ?? elementPreview?.sectionIds}
          selected={effectiveSelected} inspectedBoardId={inspectedBoardId} onSelect={select} onInspectBoard={onInspectBoard} onFitSection={canMoveBoards ? sections.fitSectionToContent : undefined} onUnbridgedEditAttempt={onUnbridgedEditAttempt} onFollow={follow} overlays={overlays} agents={sceneAgents} changeBatches={canCollaborateAgent ? changeBatches : noAgents} activeGlowBoardIds={resolvedGlowBoardIds} previews={previews} identities={runtime?.identities} mocks={runtime?.mocks}
          flowLinks={flowLinks}
          {...free.flowProps}
          onAnnotate={mode === 'comment' && canWriteAnnotation ? addAnnotation : undefined} mode={mode} inspecting={inspecting} hostPick={hostPick} isPublicReview={isPublicReview} onRetryBoard={onRefreshScene} onResumeInterruptedBoard={onResumeInterruptedBoard} sources={sources} live={live} bridges={bridges} parkedBoards={parkedBoards} boardOrder={boardOrder} />
        {guides.guideLayer}
      </BoardContext>
      {marquee && <div className="canvas-marquee" data-testid="canvas-marquee"
        style={{ left: marquee.box.left, top: marquee.box.top, width: marquee.box.width, height: marquee.box.height }} aria-hidden="true" />}
      {zoomTool.zoomBox && <div className="canvas-zoom-box" data-testid="canvas-zoom-box"
        style={{ left: zoomTool.zoomBox.left, top: zoomTool.zoomBox.top, width: zoomTool.zoomBox.width, height: zoomTool.zoomBox.height }} aria-hidden="true" />}
      {sections.drawPreview && <div className="canvas-section-draw-preview" data-testid="section-draw-preview"
        style={{ left: sections.drawPreview.box.left, top: sections.drawPreview.box.top, width: sections.drawPreview.box.width, height: sections.drawPreview.box.height }} aria-hidden="true" />}
      {canMoveBoards && toolbarTextIds.length > 0 && <FreeTextToolbar area={area} id={toolbarTextIds[0]} fontSize={toolbarFontSize}
        hasFixedWidth={toolbarHasFixedWidth} onChange={value => { void free.setFontSize(toolbarTextIds, value); }}
        onResetAutoWidth={() => { void free.resetTextAutoWidth(toolbarTextIds); }} />}
      {canCollaborateAgent && <AgentCursorsLayer agents={sceneAgents} scene={paintedScene} elementBoxes={elementBoxes} />}
      {worldPinLayer}
      {activeNotice ? <p className="board-move-notice" role="alert" data-testid={isSectionNotice ? 'section-notice' : undefined}>{activeNotice}</p>
        : refreshingScene && <p className="board-move-notice" role="status" data-testid="scene-refresh-notice">正在刷新当前场景画板…</p>}
      {!suppressEmptyState && scene.id === ':overview' && scene.boards.length === 0 && scene.captions.length === 0 && !(paintedScene.elements?.length) &&
        <div className="ui-canvas-empty"><EmptyState title="还没有画板。" hint="添加设计稿后，画板会显示在这里。" /></div>}
      <CanvasToolbar onZoomCommand={runZoomCommand} onCreateGroup={canMoveBoards && model ? () => onMode(mode === 'section' ? 'preview' : 'section') : null} onAutoArrange={canMoveBoards && model && (scene.boards.length || scene.captions.some(c => c.kind === 'section')) ? () => { void sections.autoArrange(); } : null} autoArrangeLabel={selectedBoardIds.size >= 2 ? '自动整理所选画板' : (selectedBoardIds.size === 0 && selectedList.filter(id => sections.hasSection(id)).length >= 2 ? '自动整理所选分组' : (selectedList.length === 1 && sections.hasSection(selectedList[0]) ? '自动整理分组' : '自动整理'))} hasBoardSelection={selectedBoardIds.size > 0} canEditCanvas={Boolean(canMoveBoards)} canWriteAnnotation={canWriteAnnotation}
        onFocus={scene.boards.length ? () => follow(scene.boards.find(board => selectedSet.has(board.id))?.id ?? scene.boards[0].id) : undefined}
        mode={mode} onMode={onMode} spacePanning={spacePanning} mobile={mobile}
        overlays={overlays} onToggleOverlays={onToggleOverlays} agentTrigger={agentTrigger} changeSheetTrigger={changeSheetTrigger} />
    </section>
    <CanvasAnnotations scene={paintedScene} review={review} bridges={bridges} area={area}
      visible={Boolean(active && (Boolean(review.voice?.isActive) || Boolean(review.active) || Boolean(review.remove) || Boolean(review.draft && review.draft.targetKind !== 'free-canvas') || Boolean(overlays && Array.isArray(review.parked) && review.parked.some(entry => entry?.targetKind !== 'free-canvas')) || mode === 'comment' || (!(canCollaborateAgent && !isPublicReview) && mode !== 'edit' && overlays)))}
      overlays={overlays} hidePassivePins={Boolean(canCollaborateAgent && !isPublicReview)} hideDraftComposer={Boolean(canCollaborateAgent && !isPublicReview)} suppressedBoardIds={suppressedBoardIds} mode={mode} pointer={pointer} hasWakeableAgent={hasWakeableAgent} canCreateSession={canCreateSession} directTargetAgent={directTargetAgent} directNeedsAgentPick={directNeedsAgentPick} directLaunchContext={directLaunchContext} directAgents={directAgents} onSelectDirectTargetAgent={onSelectDirectTargetAgent}
      agents={sceneAgents} changeItemsByAnnotationId={changeItemsByAnnotationId}
      onMarkVerified={onMarkVerified} onCompleteComment={onCompleteComment} onMarkHandled={onMarkHandled}
      onPositionMarker={positionMarker} onZoomCluster={expandCluster} />
    {active && statusControls && createPortal(<CanvasStatusActions history={history} styleHistory={styleHistory}
      cameraStore={cameraStore} onZoom={level => zoomAroundCenter(() => level)} onZoomCommand={runZoomCommand} onHelp={onHelp} />, statusControls)}
  </>;
}
