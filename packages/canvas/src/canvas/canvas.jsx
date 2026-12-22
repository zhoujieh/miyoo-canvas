import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { createPortal } from 'react-dom';
import { BoardContext } from '../board/board-context';
import { CanvasAnnotations } from '../review/canvas-review';
import { CanvasToolbar } from './canvas-toolbar';
import { useGuides } from './canvas-guides';
import { boardAlignment, boardDragPosition, sameBoardPosition, snapBoardDrag } from './canvas-guides.mjs';
import { bindCanvasZoom } from './canvas-zoom-input.mjs';
import { sanitizeCanvasZoomMessage, subscribeAllBridgeInspections } from '../board/board-bridge';
import { FlowScene, clampZoom, useFlowAdapter } from '../flow/flow-adapter';
import { useFlowLinks } from '../flow/use-flow-links';
import { composingEvent, dispatchCanvasDeleteKeydown, editingEvent } from '../review/review-tools';
import { elementsInMarquee, mergePaintedScene, resolveTextToolbar } from './free-elements-model.mjs';
import { useFreeElements } from './use-free-elements';
import { useBoardResize } from './use-board-resize';
import { useSections } from './use-sections';
import { FreeTextToolbar } from './free-text-toolbar';
import { createLiveScheduler } from '../board/live-scheduler.mjs';
import { capacity } from '../board/live-budget.mjs';
import { buildAllBoardSources, buildBoardOrderIndex, collectParkedBoards, pauseLiveDisplays } from '../board/live-pool.mjs';
import { CanvasStatusActions } from '../workspace/status-bar';
import { measureViewport, viewportObstacle } from '../workspace/viewport-insets.mjs';
import { AgentCursorsLayer, useAgentElementBoxes } from '../agents/agent-cursors';
import { agentInScene, deriveAgentCursors, noAgents } from '../agents/agent-presence';
import { animateCamera, reducedMotion } from '../ui/motion';
import { SCENE_FIT_CEILING, applySceneSwitchCamera, defaultCamera, fitSceneCamera, resolveSceneMountCamera, runSceneEntryTransition, titleGeometry } from './camera-session.mjs';
import { boardsInMarquee, marqueeRect, mergeMarqueeSelection, normalizeSelection, screenRectToWorld, shouldDeselectOnBridgeEscape, snapGroupDrag } from './board-selection.mjs';
import { canvasDensity, shouldHideBoardTitles } from '../ui/panel-state.mjs';
import { EmptyState } from '../ui';

export { dispatchCanvasDeleteKeydown };

const zoomStep = 1.25;
const isSpaceKey = event => event.code === 'Space' || event.key === ' ';

function broadcastBridgeCommand(bridges, cmd, payload, excludeFrame = null) {
  for (const [, targetFrame] of bridges.entries()) {
    if (!targetFrame?.ready || targetFrame === excludeFrame) continue;
    void targetFrame.request(cmd, payload).catch(() => {});
  }
}

function commandZoom(event) {
  if (!event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === '0') return 'zoom-fit';
  if (event.key === '-' || event.key === '−') return 'zoom-out';
  if (event.key === '+' || event.key === '=') return 'zoom-in';
}

const fit = (view, entries, ceiling) => fitSceneCamera(view, entries, ceiling, clampZoom);

export function Canvas({ data, model, onChooseScene, scene, selected, inspectedBoardId, onSelect, onInspectBoard, onUnbridgedEditAttempt, onDeleteSelected, active, overlays, onToggleOverlays, scope, cameraSession, initialView, cameraOrigin, title,
  mode, onMode, review, bridges, runtime, previews = [], mobile, inspecting, boardFocus, isPublicReview = false,
  statusControls, history, propertyHistory = history, styleHistory, onHelp, agents = noAgents, connectedAgents = noAgents,
  changeItems = noAgents, changeBatches = noAgents, hasWakeableAgent = true, canCreateSession = false, directTargetAgent = null, directNeedsAgentPick = false, directLaunchContext = null, directAgents = noAgents, onSelectDirectTargetAgent = null, boardMoves, restoreCanvas, canMoveBoards,
  canWriteAnnotation = true, canCollaborateAgent = true, canManageScenarios = true,
  cameraControlRef, changeItemsByAnnotationId, suppressedBoardIds = null, suppressEmptyState = false, onMarkVerified, onCompleteComment, onMarkHandled, onRefreshScene = null, refreshingScene = false, onRefreshAll = null, onExpandElement = null, expandingElement = false, agentTrigger = null, changeSheetTrigger = null }) {
  const selectedList = useMemo(() => normalizeSelection(
    Array.isArray(selected) ? selected : selected ? [selected] : [],
  ), [selected]);
  const selectedSet = useMemo(() => new Set(selectedList), [selectedList]);
  const primarySelected = selectedList.length === 1 ? selectedList[0] : null;
  const [marquee, setMarquee] = useState(null);
  const selectedListRef = useRef(selectedList);
  selectedListRef.current = selectedList;
  const sceneRef = useRef(scene);
  sceneRef.current = scene;
  const onDeleteSelectedRef = useRef(onDeleteSelected);
  onDeleteSelectedRef.current = onDeleteSelected;
  const cursorAgents = useMemo(
    () => deriveAgentCursors({ presenceAgents: agents, connectedAgents, changeItems, changeBatches }),
    [agents, connectedAgents, changeItems, changeBatches],
  );
  const sceneAgents = useMemo(() => {
    const visible = cursorAgents.filter(agent => agentInScene(agent, scene));
    return visible.length ? visible : noAgents;
  }, [cursorAgents, scene]);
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
      if (gesture.current?.kind === 'marquee') {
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
  const boardGesture = useRef(null);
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
      setSpacePan(false);
    }
  }, [active, stopCamera, setSpacePan]);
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
  const [zoom, setZoom] = useState(initialCamera.s);
  const camera = useRef({ x: -initialCamera.x * initialCamera.s, y: -initialCamera.y * initialCamera.s, zoom: initialCamera.s });
  const sources = useMemo(() => buildAllBoardSources({ model, scene, runtime, previews }), [model, scene, runtime, previews]);
  const sceneBoardIds = useMemo(() => new Set(scene.boards.map(board => board.id)), [scene.boards]);
  const policy = runtime?.policy.liveBudget;
  const ceiling = capacity(navigator, policy);
  const [live, setLive] = useState(() => new Map());
  const scheduler = useRef(null);
  const wake = useRef(null), throttledRef = useRef(false), hasParkedRef = useRef(false), updateLiveRef = useRef(null);
  const drafts = styleHistory?.drafts;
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
    scheduler.current ??= createLiveScheduler();
    const { local, full } = measureViewport(area.current);
    const now = performance.now();
    const { displays: next, wake: deadline, throttled } = scheduler.current({
      sceneId: scene.id, boards: scene.boards, allBoards: model?.boards, sources, full, local, view: camera.current,
      selection: primarySelected, drafts, budget: { areaRatio: policy?.areaRatio, maxFrames: ceiling },
      settled: id => Boolean(bridges?.get?.(id)?.settled),
      snapshotRevision: id => bridges?.snapshotRevision?.(id) ?? 0,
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
    style.setProperty('--miyoo-camera-x', viewport.x + 'px');
    style.setProperty('--miyoo-camera-y', viewport.y + 'px');
    style.setProperty('--miyoo-camera-zoom', viewport.zoom);
    setZoom(viewport.zoom);
    updateLiveRef.current?.();
    guidePaint.current?.();
    if (!sceneEntering.current) cameraSession.update(sceneRef.current.id, viewport);
  });
  const guides = useGuides({ scope, scene: scene.id, camera, area, overlaysVisible: overlays, alignment: preview?.alignment ?? elementPreview?.alignment ?? sectionGuides?.alignment, spacing: preview?.spacing ?? elementPreview?.spacing ?? sectionGuides?.spacing });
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
      setMarquee(null); setPreview(null); setElementPreview(null); setSectionGuides(null); setPointer(null);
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
    updateLive();
    const unsub = active && bridges?.subscribe ? bridges.subscribe(() => { if (throttledRef.current || hasParkedRef.current) updateLiveRef.current?.(); }) : null;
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

  const select = useCallback((id, user = true, options) => {
    behavior.current = 'free';
    if (user) flowLinksRef.current?.clearLinkSelection();
    onSelect(id, user, options);
  }, [onSelect]);
  const free = useFreeElements({ active, scene, mode, onMode, area, adapter, lastPointer, history, boardMoves, onSelect: select, onElementPreview: setElementPreview, canEditCanvas: Boolean(canMoveBoards) });
  const sections = useSections({ active, data, model, scene, mode, onMode, area, camera, adapter, canMoveBoards, selectedList, boardPreview: preview, boardMoves, propertyHistory, suppressBoardClick, onSelect: select, onInspectSection: onInspectBoard, onStopCamera: stopCamera, onSectionGuides: setSectionGuides });
  const sectionsRef = useRef(sections);
  sectionsRef.current = sections;
  const boardResize = useBoardResize({ active, data, model, scene, mode, area, camera, canMoveBoards, propertyHistory, suppressBoardClick, onPreview: setPreview, onStopCamera: stopCamera });
  const boardResizeRef = useRef(boardResize);
  boardResizeRef.current = boardResize;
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
      else if (message.type === BRIDGE_PAGE_TYPES.SHORTCUT && message.key === 'escape' &&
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
    cameraControlRef.current = { pan };
    return () => {
      if (cameraControlRef.current?.pan === pan) cameraControlRef.current = null;
    };
  }, [cameraControlRef, pan]);

  useEffect(() => {
    if (!active) return;
    const viewport = area.current;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    const releaseSpace = () => setSpacePan(false);
    const releaseModPick = () => setHostPick(false);
    window.addEventListener('keydown', event => {
      if (event.defaultPrevented || composingEvent(event) || editingEvent(event) ||
        document.querySelector('dialog[open]') || event.target.closest?.('[role="menu"]')) return;
      if (event.key === 'Escape' && gesture.current?.kind === 'marquee') {
        const current = gesture.current;
        gesture.current = null;
        setMarquee(null);
        if (viewport.hasPointerCapture(current.id)) viewport.releasePointerCapture(current.id);
        event.preventDefault();
        return;
      }
      if (sectionsRef.current?.handleKeyDown(event) || boardResizeRef.current?.handleKeyDown(event)) return;
      if (event.key === 'Escape' && boardGesture.current) {
        stopBoardDrag();
        event.preventDefault();
        return;
      }
      if (flowLinksRef.current?.handleKeyDown(event, { active, mode: viewport.dataset.mode, hasGuideSelection: Boolean(guidesRef.current?.selected) })) return;
      if (canMoveBoards && dispatchCanvasDeleteKeydown(event, {
        active,
        mode: viewport.dataset.mode,
        hasGuideSelection: Boolean(guidesRef.current?.selected),
        selectedCount: selectedListRef.current.length,
        canDeleteSingle: selectedListRef.current.some(id =>
          sceneRef.current.boards?.some(board => board.id === id) ||
          sceneRef.current.elements?.some(el => el.id === id) ||
          sectionsRef.current?.hasSection(id)),
        onDelete: () => onDeleteSelectedRef.current?.(),
      })) return;
      if (!event.altKey && !event.repeat && event.metaKey !== event.ctrlKey && event.key.toLowerCase() === 'z') {
        // 编辑元素时由原有快捷键分发处理，局部控件先接收按键。
        if (canMoveBoards && (boardGesture.current?.dragging || (viewport.dataset.mode !== 'edit' &&
            !document.querySelector(':popover-open :is([role="menu"],[role="dialog"],[role="listbox"]), :popover-open:is([role="menu"],[role="dialog"],[role="listbox"])') &&
            restore.current(event.shiftKey)))) event.preventDefault();
        return;
      }
      const command = commandZoom(event);
      if (command) {
        event.preventDefault();
        runZoomCommand(command);
      }
      if ((event.key === 'Meta' || event.key === 'Control') && !event.altKey && (event.metaKey || event.ctrlKey) &&
          viewport.dataset.mode === 'preview' && !viewport.hasAttribute('data-space-pan')) {
        setHostPick(true);
      }
      if (!isSpaceKey(event) || event.altKey || event.ctrlKey || event.metaKey ||
          (!viewport.matches(':hover') && !viewport.contains(event.target)) ||
          (event.target.closest?.('button,a,[role="button"]') && !event.target.closest?.('.board-title, .board-hit-target, .section-title-btn'))) return;
      event.preventDefault();
      releaseModPick();
      setSpacePan(true);
    }, options);
    window.addEventListener('keyup', event => {
      if (isSpaceKey(event)) releaseSpace();
      if (event.key === 'Meta' || event.key === 'Control') releaseModPick();
    }, options);
    window.addEventListener('blur', () => { releaseSpace(); releaseModPick(); }, options);
    document.addEventListener('visibilitychange', () => { if (document.hidden) { releaseSpace(); releaseModPick(); } }, options);
    viewport.addEventListener('pointermove', event => {
      lastPointer.current = { x: event.clientX, y: event.clientY };
    }, options);
    viewport.addEventListener('pointerleave', () => { lastPointer.current = null; }, options);
    const stopZoom = bindCanvasZoom(viewport, {
      pointAt(x, y, event) {
        if (boardGesture.current?.dragging && event.type !== 'touchstart') return;
        if (event.target.closest?.('[data-canvas-controls]')) return;
        const point = Number.isFinite(x) && Number.isFinite(y) ? { x, y } : lastPointer.current;
        const hit = point && document.elementFromPoint(point.x, point.y);
        if (hit && viewport.contains(hit) && !hit.closest('[data-canvas-controls]')) return point;
      },
      zoom({ x, y, factor, dx, dy }) {
        stopCamera();
        broadcastBridgeCommand(bridges, BRIDGE_COMMANDS.CLEAR_HOVER);
        const rect = viewport.getBoundingClientRect();
        zoomAt(previous => previous * factor, x - rect.left, y - rect.top, dx, dy);
      },
      pageHeight: () => viewport.clientHeight,
      onTouchStart() {
        stopBoardDrag();
        setMarquee(null);
        const current = gesture.current;
        gesture.current = null;
        if (current && viewport.hasPointerCapture(current.id)) viewport.releasePointerCapture(current.id);
      },
      onOtherWheel(event) {
        if (event.target.closest?.('[data-canvas-controls]') || event.metaKey || event.ctrlKey) return;
        event.preventDefault();
        if (viewport.hasAttribute('data-space-pan')) return;
        if (!boardGesture.current?.dragging) pan(-event.deltaX, -event.deltaY);
      },
    });
    return () => { controller.abort(); stopZoom(); releaseSpace(); releaseModPick(); };
  }, [active, bridges, pan, runZoomCommand, setHostPick, setSpacePan, stopCamera, zoomAt]);

  useEffect(() => {
    const updateAlt = event => {
      const drag = boardGesture.current;
      if (event.key !== 'Alt' || !drag?.dragging || drag.snap === !event.altKey) return;
      drag.snap = !event.altKey;
      scheduleBoardDrag(drag);
    };
    if (!active) { stopBoardDrag(); return; }
    // 不监听 window blur 取消拖动（live iframe 抢焦点会让父窗口 blur，拖动中途被取消会回原位）；卡住的手势由 moveBoardDrag 的 buttons===0 兜底。
    window.addEventListener('keydown', updateAlt);
    window.addEventListener('keyup', updateAlt);
    return () => {
      window.removeEventListener('keydown', updateAlt);
      window.removeEventListener('keyup', updateAlt);
      stopBoardDrag();
    };
  }, [active]);

  function startBoardDrag(event, handle) {
    if (!canMoveBoards || boardGesture.current || !event.isPrimary || event.button !== 0) return;
    const id = handle.closest('[data-board]').dataset.board;
    const board = scene.boards.find(item => item.id === id);
    if (!board) return;
    const point = { x: event.clientX, y: event.clientY };
    const multiBoards = selectedSet.has(id) && selectedList.length >= 2
      ? selectedList.map(itemId => scene.boards.find(item => item.id === itemId)).filter(Boolean)
      : [];
    const drag = multiBoards.length >= 2
      ? (() => {
          const movingIds = new Set(multiBoards.map(item => item.id));
          return {
            id: event.pointerId,
            board,
            boards: multiBoards,
            movingIds,
            beforeMap: Object.fromEntries(multiBoards.map(item => [item.id, boardMoves.position(item.id)])),
            origin: point,
            point,
            snap: !event.altKey,
            touch: event.pointerType === 'touch' && handle.dataset.boardMoveHandle === 'surface',
            etag: boardMoves.etag,
            peers: scene.boards.filter(item => !movingIds.has(item.id)),
            viewport: area.current,
            target: event.target,
          };
        })()
      : {
          id: event.pointerId,
          board,
          origin: point,
          point,
          snap: !event.altKey,
          touch: event.pointerType === 'touch' && handle.dataset.boardMoveHandle === 'surface',
          etag: boardMoves.etag,
          before: boardMoves.position(id),
          peers: scene.boards.filter(item => item.id !== id),
          viewport: area.current,
          target: event.target,
        };
    boardGesture.current = drag;
    drag.viewport.setAttribute('data-board-press', '');
    drag.target.setPointerCapture(drag.id);
    if (drag.touch) drag.timer = setTimeout(() => activateBoardDrag(drag), 350);
  }

  function activateBoardDrag(drag) {
    stopCamera();
    behavior.current = 'free';
    drag.dragging = true;
    drag.zoom = camera.current.zoom;
    drag.viewport.setPointerCapture(drag.id);
    drag.viewport.focus({ preventScroll: true });
    suppressBoardClick.current = true;
    scheduleBoardDrag(drag);
  }

  function dragPosition(drag) {
    if (drag.boards) {
      return snapGroupDrag(
        drag.boards,
        drag.board,
        { x: drag.point.x - drag.origin.x, y: drag.point.y - drag.origin.y },
        drag.peers,
        drag.zoom,
        drag.snap,
      );
    }
    const grid = boardDragPosition(drag.board, { x: drag.point.x - drag.origin.x, y: drag.point.y - drag.origin.y }, drag.zoom, drag.snap);
    return snapBoardDrag(grid, drag.board, drag.peers, drag.zoom, drag.snap);
  }

  function scheduleBoardDrag(drag) {
    if (drag.frame) return;
    drag.frame = requestAnimationFrame(() => {
      drag.frame = 0;
      if (drag.boards) {
        const { positionsById, alignment, spacing } = dragPosition(drag);
        setPreview({
          ids: drag.movingIds,
          positionsById,
          moving: true,
          alignment: drag.snap ? alignment : null,
          spacing: drag.snap ? spacing : null,
        });
        return;
      }
      const { position, spacing } = dragPosition(drag);
      setPreview({ id: drag.board.id, position, moving: true,
        alignment: drag.snap ? boardAlignment({ ...drag.board, ...position }, drag.peers, drag.zoom, { markers: true }) : null,
        spacing: drag.snap ? spacing : null });
    });
  }

  function moveBoardDrag(event) {
    const drag = boardGesture.current;
    if (drag?.id !== event.pointerId) return;
    if (event.pointerType === 'mouse' && event.buttons === 0) { stopBoardDrag(); return; }
    drag.point = { x: event.clientX, y: event.clientY };
    drag.snap = !event.altKey;
    if (!drag.dragging) {
      if (Math.hypot(drag.point.x - drag.origin.x, drag.point.y - drag.origin.y) < (drag.touch ? 8 : 4)) return;
      if (drag.touch) { stopBoardDrag(); return; }
      activateBoardDrag(drag);
    }
    scheduleBoardDrag(drag);
  }

  function stopBoardDrag({ keepPreview = false } = {}) {
    const drag = boardGesture.current;
    if (!drag) return;
    boardGesture.current = null;
    drag.viewport.removeAttribute('data-board-press');
    clearTimeout(drag.timer);
    cancelAnimationFrame(drag.frame);
    if (drag.viewport.hasPointerCapture(drag.id)) drag.viewport.releasePointerCapture(drag.id);
    if (drag.target.hasPointerCapture(drag.id)) drag.target.releasePointerCapture(drag.id);
    if (drag.dragging && !keepPreview) setPreview(null);
    return drag;
  }

  async function commitDropPreview(lockedPreview, dropPayload, fallbackSave) {
    setPreview(lockedPreview);
    let saving = null;
    try {
      const handled = await sections.commitBoardDrop(dropPayload);
      if (!handled) saving = fallbackSave();
    } finally {
      setPreview(current => (current === lockedPreview ? null : current));
    }
    await saving;
  }

  async function dropBoard(event) {
    if (boardGesture.current?.id !== event.pointerId) return;
    const drag = stopBoardDrag({ keepPreview: true });
    if (!drag.dragging) {
      // 快速一拽缺少足够 pointermove：松手时按抬起点补激活（<4px 仍是点击；触摸拖动只能长按激活）。
      if (drag.touch || Math.hypot(event.clientX - drag.origin.x, event.clientY - drag.origin.y) < 4) return;
      drag.dragging = true;
      drag.zoom = camera.current.zoom;
      suppressBoardClick.current = true;
    }
    drag.point = { x: event.clientX, y: event.clientY };
    drag.snap = !event.altKey;
    if (drag.boards) {
      const { delta: desiredDelta } = dragPosition(drag);
      if (desiredDelta.x === 0 && desiredDelta.y === 0) { setPreview(null); return; }
      const currentGroup = drag.boards.map(item => boardMoves.boards.get(item.id) ?? item);
      const positionsById = Object.fromEntries(currentGroup.map(item => [item.id, { x: item.x + desiredDelta.x, y: item.y + desiredDelta.y }]));
      const locked = { ids: drag.movingIds, positionsById, moving: false, alignment: null, spacing: null };
      return commitDropPreview(locked, { boards: drag.boards, positionsById, beforeMap: drag.beforeMap, etag: drag.etag }, () => boardMoves.moveBatch(drag.boards, drag.beforeMap, positionsById, drag.etag));
    }
    const { position: desired } = dragPosition(drag);
    if (sameBoardPosition(drag.board, desired)) { setPreview(null); return; }
    const locked = { id: drag.board.id, position: desired, moving: false, alignment: null, spacing: null };
    return commitDropPreview(locked, { boards: [drag.board], positionsById: { [drag.board.id]: desired }, beforeMap: { [drag.board.id]: drag.before }, etag: drag.etag }, () => boardMoves.move(drag.board, drag.before, desired, drag.etag));
  }

  function marqueeHits(start, end) {
    const box = marqueeRect(start, end);
    const worldBox = screenRectToWorld(box, camera.current);
    const heading = titleGeometry(camera.current.zoom).height / (camera.current.zoom || 1);
    const hits = [
      ...boardsInMarquee(scene.boards, worldBox, { heading }),
      ...elementsInMarquee(free.geometryScene.elements, worldBox),
    ];
    return { box, hits };
  }

  function beginPan(event) {
    suppressBoardClick.current = false;
    const space = area.current.hasAttribute('data-space-pan');
    if (free.handlePointerDown(event, space)) return;
    if (boardResize.handlePointerDown(event, space)) return;
    if (sections.handlePointerDown(event, space)) return;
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
  function endPan(event) {
    const previous = gesture.current;
    if (previous?.id !== event.pointerId) return;
    gesture.current = null;
    if (previous.kind === 'marquee') {
      setMarquee(null);
      if (!previous.moved) {
        if (!previous.additive) {
          review.leave();
          onSelect(null);
          guides.setSelected(null);
          flowLinksRef.current?.clearLinkSelection();
        }
        return;
      }
      const rect = area.current.getBoundingClientRect();
      const current = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      const { hits } = marqueeHits(previous.start, current);
      const nextSelection = mergeMarqueeSelection(previous.baseSelection, hits, { additive: previous.additive });
      review.leave();
      guides.setSelected(null);
      onSelect(nextSelection, true);
      return;
    }
    if (previous.blank && !previous.moved) {
      review.leave();
      onSelect(null);
      guides.setSelected(null);
      flowLinksRef.current?.clearLinkSelection();
    }
  }

  function addAnnotation(board, point) {
    if (area.current.hasAttribute('data-space-pan')) return;
    behavior.current = 'free';
    review.add(board, point);
  }

  const paintedScene = useMemo(() => sections.applyPreview(mergePaintedScene(free.geometryScene, preview, free.draftElement, elementPreview)), [sections, free.geometryScene, preview, free.draftElement, elementPreview]);

  const { ids: toolbarTextIds, fontSize: toolbarFontSize, hasFixedWidth: toolbarHasFixedWidth } = useMemo(
    () => resolveTextToolbar({ active, selectedList, elements: paintedScene.elements, draftId: free.draftElement?.id, editingId: free.editingElementId }),
    [active, selectedList, paintedScene.elements, free.draftElement, free.editingElementId],
  );
  const effectiveSelected = marquee
    ? marquee.selection
    : sections.drawPreview
      ? sections.drawPreview.capturedIds
      : selectedList;

  return <>
    <section ref={area} className="canvas-plane" tabIndex={-1} aria-label={title + ' · 场景画布'} data-mode={mode}
      data-marker-cursor={Boolean(active && mode === 'comment' && pointer && !pointer.frame) || undefined}
      data-density={canvasDensity(zoom)} data-board-titles-hidden={shouldHideBoardTitles(zoom) || undefined}
      data-marquee={Boolean(marquee) || undefined}
      data-board-move-enabled={canMoveBoards || undefined} data-board-moving={preview?.moving || undefined}
      onPointerDown={beginPan} onPointerMove={event => {
        free.moveElementGesture(event); boardResize.handlePointerMove(event); sections.handlePointerMove(event); moveBoardDrag(event); guides.move(event); movePan(event);
        if (mode === 'comment') {
          if (event.target.closest?.('.board-hit-target') && !event.buttons &&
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
        if (gesture.current?.id === event.pointerId) { gesture.current = null; setMarquee(null); }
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
          if (event.buttons !== 0 && ((board?.id === event.pointerId && board.dragging) || free.recapture(event.pointerId) || boardResize.isRecapturable(event.pointerId) || sections.isRecapturable(event.pointerId))) {
            try { area.current.setPointerCapture(event.pointerId); } catch { /* 指针已失效 */ }
            return;
          }
          // 松手时 lostpointercapture 可能先于 pointerup（pointerup 落在 iframe 上）：在此按合法抬起点落位，随后的 pointerup 即被忽略。
          if (event.buttons === 0) { void free.endElementGesture(event); void boardResize.handlePointerUp(event); void sections.handlePointerUp(event, { lostCapture: true }); void dropBoard(event); } else { free.stopElementGesture(); boardResize.stopGesture(); sections.stopGesture(); if (board?.id === event.pointerId) stopBoardDrag(); }
        }
        guides.end(event);
        if (gesture.current?.id === event.pointerId) { gesture.current = null; setMarquee(null); }
      }}>
      <BoardContext area={area} guides={guides} bridges={bridges} sources={sources} data={data} runtime={runtime} propertyHistory={propertyHistory} canManageScenarios={canManageScenarios} onFocusBoard={follow} onRefreshScene={onRefreshScene} refreshingScene={refreshingScene} onRefreshAll={onRefreshAll} onExpandElement={canMoveBoards ? onExpandElement : null} expandingElement={expandingElement} selectedBoardIds={[...selectedBoardIds]} selectedBoardCount={selectedBoardIds.size} onCreateGroup={canMoveBoards ? (opts => { void sections.createGroup(opts?.clientX != null ? { boardIds: [], worldPoint: sections.clientToWorld(opts.clientX, opts.clientY) } : { boardIds: opts?.boardIds ?? null }); }) : null} onAutoArrange={canMoveBoards ? (scope => { void sections.autoArrange(scope); }) : null} onDeleteBoards={canMoveBoards ? (ids => { void onDeleteSelected?.(ids); }) : null} onInspectSection={canMoveBoards ? onInspectBoard : null} onDissolveSection={canMoveBoards ? (id => { void sections.dissolveGroup(id); }) : null} onDeleteSection={canMoveBoards ? (id => { void sections.deleteGroup(id); }) : null}>
        <div className="canvas-grid" aria-hidden="true" />
        <FlowScene adapter={adapter} scene={paintedScene} active={active} canMoveBoards={canMoveBoards} moving={preview?.moving ? (preview.ids ?? preview.id) : undefined} movingSectionId={sections.movingSectionId}
          selected={effectiveSelected} inspectedBoardId={inspectedBoardId} onSelect={select} onInspectBoard={onInspectBoard} onFitSection={canMoveBoards ? sections.fitSectionToContent : undefined} onUnbridgedEditAttempt={onUnbridgedEditAttempt} onFollow={follow} overlays={overlays} agents={sceneAgents} changeBatches={changeBatches} previews={previews} identities={runtime?.identities} mocks={runtime?.mocks}
          flowLinks={flowLinks}
          {...free.flowProps}
          onAnnotate={mode === 'comment' && canWriteAnnotation ? addAnnotation : undefined} mode={mode} inspecting={inspecting} hostPick={hostPick} isPublicReview={isPublicReview} onRetryBoard={onRefreshScene} sources={sources} live={live} bridges={bridges} parkedBoards={parkedBoards} boardOrder={boardOrder} />
        {guides.guideLayer}
      </BoardContext>
      {marquee && <div className="canvas-marquee" data-testid="canvas-marquee"
        style={{ left: marquee.box.left, top: marquee.box.top, width: marquee.box.width, height: marquee.box.height }} aria-hidden="true" />}
      {sections.drawPreview && <div className="canvas-section-draw-preview" data-testid="section-draw-preview"
        style={{ left: sections.drawPreview.box.left, top: sections.drawPreview.box.top, width: sections.drawPreview.box.width, height: sections.drawPreview.box.height }} aria-hidden="true" />}
      {canMoveBoards && toolbarTextIds.length > 0 && <FreeTextToolbar area={area} id={toolbarTextIds[0]} fontSize={toolbarFontSize}
        hasFixedWidth={toolbarHasFixedWidth} onChange={value => { void free.setFontSize(toolbarTextIds, value); }}
        onResetAutoWidth={() => { void free.resetTextAutoWidth(toolbarTextIds); }} />}
      {canCollaborateAgent && <AgentCursorsLayer agents={sceneAgents} scene={paintedScene} elementBoxes={elementBoxes} />}
      {(boardMoves.notice || free.pasteNotice || sections.notice || (!inspectedBoardId && propertyHistory?.notice))
        ? <p className="board-move-notice" role="alert" data-testid={!boardMoves.notice && !free.pasteNotice && (sections.notice || (!inspectedBoardId && propertyHistory?.notice)) ? 'section-notice' : undefined}>{boardMoves.notice || free.pasteNotice || sections.notice || (!inspectedBoardId && propertyHistory?.notice)}</p>
        : refreshingScene && <p className="board-move-notice" role="status" data-testid="scene-refresh-notice">正在刷新当前场景画板…</p>}
      {!suppressEmptyState && scene.id === ':overview' && scene.boards.length === 0 && scene.captions.length === 0 && !(paintedScene.elements?.length) &&
        <div className="ui-canvas-empty"><EmptyState title="还没有画板。" hint="添加设计稿后，画板会显示在这里。" /></div>}
      <CanvasToolbar onZoomCommand={runZoomCommand} onCreateGroup={canMoveBoards && model ? () => onMode(mode === 'section' ? 'preview' : 'section') : null} onAutoArrange={canMoveBoards && model && scene.boards.length ? () => { void sections.autoArrange(); } : null} autoArrangeLabel={selectedBoardIds.size >= 2 ? '自动整理所选画板' : (selectedList.length === 1 && sections.hasSection(selectedList[0]) ? '自动整理分组' : '自动整理')} hasBoardSelection={selectedBoardIds.size > 0} canEditCanvas={Boolean(canMoveBoards)} canWriteAnnotation={canWriteAnnotation}
        onFocus={scene.boards.length ? () => follow(scene.boards.find(board => selectedSet.has(board.id))?.id ?? scene.boards[0].id) : undefined}
        mode={mode} onMode={onMode} spacePanning={spacePanning} mobile={mobile}
        overlays={overlays} onToggleOverlays={onToggleOverlays} agentTrigger={agentTrigger} changeSheetTrigger={changeSheetTrigger} />
    </section>
    <CanvasAnnotations scene={paintedScene} review={review} bridges={bridges} area={area}
      visible={active && (Boolean(review.voice?.isActive) || (mode !== 'edit' && (overlays || mode === 'comment' || Boolean(review.draft || review.active || review.remove))))}
      overlays={overlays} suppressedBoardIds={suppressedBoardIds} mode={mode} pointer={pointer} hasWakeableAgent={hasWakeableAgent} canCreateSession={canCreateSession} directTargetAgent={directTargetAgent} directNeedsAgentPick={directNeedsAgentPick} directLaunchContext={directLaunchContext} directAgents={directAgents} onSelectDirectTargetAgent={onSelectDirectTargetAgent}
      agents={sceneAgents}
      changeItemsByAnnotationId={changeItemsByAnnotationId}
      onMarkVerified={onMarkVerified}
      onCompleteComment={onCompleteComment}
      onMarkHandled={onMarkHandled}
      onPositionMarker={positionMarker} onZoomCluster={expandCluster} />
    {active && statusControls && createPortal(<CanvasStatusActions history={history} styleHistory={styleHistory}
      zoom={zoom} onZoom={level => zoomAroundCenter(() => level)} onZoomCommand={runZoomCommand} onHelp={onHelp} />, statusControls)}
  </>;
}
