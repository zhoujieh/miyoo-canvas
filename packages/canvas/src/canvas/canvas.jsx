// @ts-check
import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { BoardContext } from '../board/board-context';
import { CanvasAnnotations } from '../review/canvas-review';
import { CanvasToolbar } from './canvas-toolbar';
import { useGuides } from './canvas-guides.jsx';
import { useBoardDrag } from './use-board-drag';
import { broadcastBridgeCommand, useCanvasViewportInput } from './use-canvas-viewport-input';
import { useCanvasBridgeSubscriptions, useCanvasCameraController, useCanvasCommentPointer, useCanvasLiveRuntime, useCanvasNativeLive, useCanvasViewportObserver } from './use-canvas-runtime';
import { FlowScene } from '../flow/flow-adapter';
import { useFlowLinks } from '../flow/use-flow-links';
import { dispatchCanvasDeleteKeydown } from '../review/review-shortcuts.mjs';
import { isClientPointInCommentSafeZone } from '../review/review-geometry.mjs';
import { useCanvasZoomTool } from './use-canvas-zoom-tool';
import { elementsInMarquee, mergePaintedScene, resolveEffectiveSelection, resolveTextToolbar } from './free-elements-model.mjs';
import { useFreeElements } from './use-free-elements';
import { useBoardResize } from './use-board-resize';
import { useSections } from './use-sections';
import { FrameDrawPreview, useFrameDraw } from '../frame/use-frame-draw';
import { agentInScene, deriveAgentCursors, noAgents } from '../agents/agent-presence';

const FreeTextToolbar = /** @type {import('react').ComponentType<any>} */ (
  lazy(() => import('./free-text-toolbar').then(m => ({ default: m.FreeTextToolbar })))
);
const AgentCursorsLayer = /** @type {import('react').ComponentType<any>} */ (
  lazy(() => import('../agents/agent-cursors').then(m => ({ default: m.AgentCursorsLayer })))
);
import { titleGeometry } from './camera-session.mjs';
import { canvasAnchorStore } from './canvas-anchor-store.mjs';
import { canvasCameraStore } from './canvas-camera-store.mjs';
import { applySelectAll, resolveCanvasProps } from './top-level-selection.mjs';
import { forwardBoardAnnotation, marqueeRect, normalizeSelection, resolveMarqueeHits, sameSelection, screenRectToWorld } from './board-selection.mjs';
import { createCanvasGestureController, createCommentPointerStore } from './gesture-controller.mjs';
import { Button as _Button, EmptyState as _EmptyState } from '../ui/workspace-ui';
import { formatNativePresentationLabel, formatNativeTargetDisplayName } from '../board/native-live-model.mjs';

const EmptyState = /** @type {any} */ (_EmptyState);
const Button = /** @type {any} */ (_Button);

/** @public */
export { dispatchCanvasDeleteKeydown, forwardBoardAnnotation };

const zoomStep = 1.25;

export const Canvas = React.memo(function Canvas(/** @type {Record<string, unknown>} */ props) {
  const {
    data, model, onChooseScene: _onChooseScene, scene, selected, inspectedBoardId, onSelect, onInspectBoard, onUnbridgedEditAttempt, onDeleteSelected, active, overlays, onToggleOverlays, scope, cameraSession, initialView, cameraOrigin, title, mode, onMode, review, bridges, runtime, previews, mobile, inspecting, boardFocus, isPublicReview, statusControls: _statusControls, history, propertyHistory, styleHistory, historyEngine, historyNotice, agentStepCount, undoAgentPending, onUndoAgent, onHelp: _onHelp, agents, connectedAgents, derivedAgents, activeGlowBoardIds, selectedNodeId, onPickSurfaceNode, changeItems, changeBatches, hasWakeableAgent, canCreateSession, directTargetAgent, directNeedsAgentPick, directLaunchContext, directAgents, onSelectDirectTargetAgent, boardMoves, restoreCanvas, canMoveBoards, canWriteAnnotation, canCollaborateAgent, canManageScenarios, cameraControlRef, cameraStore, anchorStore, worldPinLayer, parkedDraftHandlers, changeItemsByAnnotationId, suppressedBoardIds, suppressEmptyState, onMarkVerified, onCompleteComment, onMarkHandled, onRefreshScene, refreshingScene, onRefreshAll, onOpenExternal, onExpandElement, onExpandBranches, expandingElement, onResumeInterruptedBoard, onFreeCanvasChat, onCreateFrame, onFigmaPaste, agentTrigger, changeSheetTrigger, onOpenCanvasSettings,
  } = /** @type {any} */ (resolveCanvasProps(props, { noAgents, canvasCameraStore, canvasAnchorStore }));
  const selectedList = useMemo(() => normalizeSelection(Array.isArray(selected) ? selected : selected ? [selected] : []), [selected]);
  const selectedSet = useMemo(() => new Set(selectedList), [selectedList]);
  const primarySelected = selectedList.length === 1 ? selectedList[0] : null;
  const [marquee, setMarquee] = useState(/** @type {any} */ (null));
  const pointerStore = useMemo(() => createCommentPointerStore(), []);
  const setPointer = pointerStore.setPointer;
  const [spacePanning, setSpacePanning] = useState(false);
  const [hostPick, setHostPickState] = useState(false);
  const [preview, setPreview] = useState(/** @type {any} */ (null));
  const [elementPreview, setElementPreview] = useState(/** @type {any} */ (null));
  const [sectionGuides, setSectionGuides] = useState(/** @type {any} */ (null));

  const area = useRef(/** @type {any} */ (null));
  const gestureCtrlRef = useRef(/** @type {any} */ (null));
  if (!gestureCtrlRef.current) gestureCtrlRef.current = createCanvasGestureController();
  const gestureCtrl = gestureCtrlRef.current;
  const latestRef = useRef(/** @type {any} */ ({
    data, scene, model, selectedList, onDeleteSelected, restoreCanvas,
    zoomTier: { density: 'normal', hideTitles: false },
    prevSceneId: scene.id, focused: null, previousMarker: null, guidePaint: null, updateLive: null,
    guides: null, free: null, sections: null, boardResize: null, boardDrag: null,
    flowLinks: null, zoomTool: null, isFreeTextEditing: false, onSelectAll: null, canvasBridge: null,
    enteringScene: false, applySceneCamera: null,
  }));
  latestRef.current.data = data;
  latestRef.current.scene = scene;
  latestRef.current.model = model;
  latestRef.current.selectedList = selectedList;
  latestRef.current.onDeleteSelected = onDeleteSelected;
  latestRef.current.restoreCanvas = restoreCanvas;

  const isFreeTextEditingRef = useMemo(() => ({
    get current() { return Boolean(latestRef.current.isFreeTextEditing); },
  }), []);

  const cursorAgents = useMemo(
    () => (derivedAgents ?? deriveAgentCursors({ presenceAgents: agents, connectedAgents, changeItems, changeBatches })),
    [derivedAgents, agents, connectedAgents, changeItems, changeBatches],
  );
  const sceneAgents = useMemo(() => {
    if (!canCollaborateAgent) return noAgents;
    const visible = cursorAgents.filter((/** @type {any} */ agent) => agentInScene(agent, scene));
    return visible.length ? visible : noAgents;
  }, [canCollaborateAgent, cursorAgents, scene]);
  const resolvedGlowBoardIds = useMemo(() => {
    if (!canCollaborateAgent) return noAgents;
    if (Array.isArray(activeGlowBoardIds)) return activeGlowBoardIds;
    if (activeGlowBoardIds instanceof Set) return [...activeGlowBoardIds];
    return null;
  }, [canCollaborateAgent, activeGlowBoardIds]);

  const {
    adapter, camera, behavior, clusterZoom, zoomTier, enteringScene,
    stopCamera, fitView, zoomAt, runZoomCommand, expandCluster, positionMarker, pan, applySceneCamera,
  } = useCanvasCameraController({
    area, scene, primarySelected, cameraSession, initialView, cameraOrigin, boardFocus,
    cameraStore, cameraControlRef, latestRef, zoomStep,
  });
  latestRef.current.enteringScene = enteringScene;
  latestRef.current.applySceneCamera = applySceneCamera;

  const setSpacePan = useCallback((/** @type {any} */ next, /** @type {any} */ sourceFrame = null) => {
    const viewport = area.current;
    const result = gestureCtrl.setSpacePan(next, { hasSourceFrame: Boolean(sourceFrame) });
    if (result.clearPointer) setPointer(null);
    if (result.clearMarquee) setMarquee(null);
    if (result.cancelZoomBox) latestRef.current.zoomTool?.cancelBox();
    if (result.releasePointerId != null && viewport?.hasPointerCapture(result.releasePointerId)) {
      viewport.releasePointerCapture(result.releasePointerId);
    }
    if (result.viewportAttr === 'set') viewport?.setAttribute('data-space-pan', '');
    else viewport?.removeAttribute('data-space-pan');
    if (!result.changed) return;
    setSpacePanning(result.active);
    broadcastBridgeCommand(bridges, BRIDGE_COMMANDS.CANVAS_SPACE, { active: result.active }, result.active ? sourceFrame : null);
  }, [bridges, gestureCtrl, setPointer]);

  const setHostPick = useCallback((/** @type {any} */ next) => {
    const result = gestureCtrl.setHostPick(next);
    if (!result.changed) return;
    setHostPickState(result.active);
    broadcastBridgeCommand(bridges, BRIDGE_COMMANDS.CANVAS_PICK, { active: result.active });
  }, [bridges, gestureCtrl]);

  useEffect(() => {
    const sync = gestureCtrl.syncMode({ active, mode });
    if (sync.hostPick.changed) {
      setHostPickState(sync.hostPick.active);
      broadcastBridgeCommand(bridges, BRIDGE_COMMANDS.CANVAS_PICK, { active: sync.hostPick.active });
    }
    if (sync.clearMarquee) setMarquee(null);
  }, [active, mode, bridges, gestureCtrl]);

  useLayoutEffect(() => {
    pointerStore.syncContext({ area: area.current, active, mode });
    if (!active) { stopCamera(); cameraStore.setMoving(false); setSpacePan(false); }
  }, [active, mode, pointerStore, stopCamera, cameraStore, setSpacePan]);

  const { sources, live, parkedBoards, boardOrder, updateLive } = useCanvasLiveRuntime({
    active, scene, model, runtime, previews, primarySelected, drafts: styleHistory?.drafts,
    bridges, isPublicReview, scope, area, camera,
  });
  latestRef.current.updateLive = updateLive;

  const guides = useGuides({ scope, scene: scene.id, camera, area, overlaysVisible: overlays, alignment: preview?.alignment ?? elementPreview?.alignment ?? sectionGuides?.alignment, spacing: preview?.spacing ?? elementPreview?.spacing ?? sectionGuides?.spacing, historyEngine });
  latestRef.current.guides = guides;
  useLayoutEffect(() => { latestRef.current.guidePaint = guides.paint; }, [guides.paint]);

  useLayoutEffect(() => {
    const switched = latestRef.current.prevSceneId !== scene.id;
    latestRef.current.prevSceneId = scene.id;
    if (switched) {
      stopCamera();
      const reset = gestureCtrl.resetForScene();
      if (reset.spacePan.changed) {
        setSpacePanning(false);
        broadcastBridgeCommand(bridges, BRIDGE_COMMANDS.CANVAS_SPACE, { active: false }, null);
      }
      area.current?.removeAttribute('data-space-pan');
      setMarquee(null);
      latestRef.current.zoomTool?.resetForScene();
      setPreview(null); setElementPreview(null); setSectionGuides(null); setPointer(null);
      const boardG = latestRef.current.boardDrag?.gestureRef?.current;
      if (boardG) {
        clearTimeout(boardG.timer);
        cancelAnimationFrame(boardG.frame);
        latestRef.current.boardDrag.gestureRef.current = null;
        area.current?.removeAttribute('data-board-press');
      }
    }
    if (!switched && !latestRef.current.enteringScene) return;
    latestRef.current.applySceneCamera?.();
  }, [scene.id, bridges, gestureCtrl, setPointer, stopCamera]);

  useCanvasViewportObserver({ active, mobile, area, behavior, fitView, updateLive });

  const { handleCommentPointerMove } = useCanvasCommentPointer({
    active, mode, area, bridges, primarySelected, live, setPointer,
    canCollaborateAgent, isPublicReview, onFreeCanvasChat, gestureCtrl,
  });

  const select = useCallback((/** @type {any} */ id, user = true, /** @type {any} */ options = undefined) => {
    behavior.current = 'free';
    if (user) latestRef.current.flowLinks?.clearLinkSelection();
    const draftId = latestRef.current.free?.draftElement?.id;
    if (draftId) {
      const keepsDraft = Array.isArray(id) ? id.includes(draftId) : id === draftId;
      if (!keepsDraft) latestRef.current.free?.clearDraftSelection?.();
    }
    onSelect(id, user, options);
  }, [behavior, onSelect]);

  const free = useFreeElements({ active, data, scene, model, mode, onMode, area, adapter, lastPointer: gestureCtrl.lastPointerRef, history, boardMoves, selectedList, selectedSet, suppressBoardClick: gestureCtrl.suppressBoardClickRef, onSelect: select, onElementPreview: setElementPreview, onFigmaPaste, canEditCanvas: Boolean(canMoveBoards) });
  latestRef.current.free = free; latestRef.current.isFreeTextEditing = Boolean(free.editingElementId);
  const frameDraw = useFrameDraw({ active, mode, area, adapter, onCreateFrame, canEditCanvas: Boolean(canMoveBoards) });
  const sections = useSections({ active, data, model, scene, elements: free.geometryScene.elements, mode, onMode, area, camera, adapter, canMoveBoards, selectedList, boardPreview: preview, boardMoves, propertyHistory, suppressBoardClick: gestureCtrl.suppressBoardClickRef, onSelect: select, onInspectSection: onInspectBoard, onStopCamera: stopCamera, onSectionGuides: setSectionGuides });
  latestRef.current.sections = sections;

  const boardResize = useBoardResize({ active, data, model, scene, mode, area, camera, canMoveBoards, propertyHistory, suppressBoardClick: gestureCtrl.suppressBoardClickRef, onPreview: setPreview, onStopCamera: stopCamera });
  latestRef.current.boardResize = boardResize;

  const boardDrag = useBoardDrag({ active, data, model, scene, elements: free.geometryScene.elements, area, camera, behavior, canMoveBoards, selectedList, selectedSet, boardMoves, sections, suppressBoardClick: gestureCtrl.suppressBoardClickRef, onPreview: setPreview, onStopCamera: stopCamera });
  latestRef.current.boardDrag = boardDrag;
  const { gestureRef: boardGesture, startBoardDrag, startBoardSwap, moveBoardDrag, stopBoardDrag, dropBoard } = boardDrag;

  const follow = useCallback((/** @type {any} */ id, /** @type {any} */ animate = undefined, /** @type {any} */ onComplete = undefined) => {
    stopCamera();
    select(id, false);
    fitView('focus', id, animate ?? true, onComplete);
  }, [select, fitView, stopCamera]);

  const selectedBoardIds = useMemo(() => new Set(selectedList.filter((/** @type {any} */ id) => scene.boards.some((/** @type {any} */ b) => b.id === id))), [scene.boards, selectedList]);
  const flowLinks = useFlowLinks({ active, scene, selectedBoardIds, area, cameraRef: camera, history: propertyHistory, onFollow: follow, canEditCanvas: Boolean(canMoveBoards) });
  latestRef.current.flowLinks = flowLinks;

  latestRef.current.canvasBridge = { mode, edges: scene.edges, runZoomCommand, zoomAt, stopCamera, follow, setSpacePan, select, inspectedBoardId };
  useCanvasBridgeSubscriptions({ active, bridges, area, gestureController: gestureCtrl, latestRef });

  const { pendingNativePrompt, setPendingNativePrompt, expandingNative, handleExpandNativeBoard } = useCanvasNativeLive({
    active, isPublicReview, scene, bridges, propertyHistory, latestRef, follow, select,
  });

  useLayoutEffect(() => {
    if (boardFocus && latestRef.current.focused !== boardFocus && scene.boards.some((/** @type {any} */ board) => board.id === boardFocus.id)) {
      latestRef.current.focused = boardFocus;
      follow(boardFocus.id, boardFocus.animate);
    }
  }, [boardFocus, follow, scene]);

  const markerDraft = review.draft?.type === 'add' ? review.draft.id : null;
  useLayoutEffect(() => {
    if (latestRef.current.previousMarker && !markerDraft && latestRef.current.previousMarker !== review.active) stopCamera();
    latestRef.current.previousMarker = markerDraft;
    setPointer(null);
  }, [markerDraft, review.active, setPointer, stopCamera]);

  latestRef.current.onSelectAll = (/** @type {any} */ nextIds) => applySelectAll({
    nextIds,
    currentIds: latestRef.current.selectedList,
    sameSelection,
    clearDraftSelection: () => latestRef.current.free?.clearDraftSelection?.(),
    leaveReview: () => review.leave(),
    clearGuideSelection: () => guides.setSelected(null),
    clearLinkSelection: () => latestRef.current.flowLinks?.clearLinkSelection(),
    select,
  });

  const zoomTool = useCanvasZoomTool({
    active, mode, onMode, area, adapter, behavior, clusterZoom,
    gesture: gestureCtrl.gestureRef,
    isFreeTextEditingRef,
    suppressBoardClick: gestureCtrl.suppressBoardClickRef,
    setHostPick, stopCamera,
  });
  latestRef.current.zoomTool = zoomTool;

  useCanvasViewportInput({
    active, area, bridges, canMoveBoards,
    canUndoRedo: Boolean(canMoveBoards || canWriteAnnotation || canManageScenarios),
    gestureController: gestureCtrl,
    latestRef,
    pan, runZoomCommand, setHostPick, setMarquee, setSpacePan, stopCamera, zoomAt,
  });

  function marqueeHits(/** @type {any} */ start, /** @type {any} */ end) {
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

  function clearAllSelections() {
    latestRef.current.free?.clearDraftSelection?.();
    review.leave();
    onSelect(null);
    guides.setSelected(null);
    latestRef.current.flowLinks?.clearLinkSelection();
  }

  function beginPan(/** @type {any} */ event) {
    gestureCtrl.markSuppressBoardClick(false);
    if (mode === 'comment') setPointer(null);
    const space = area.current.hasAttribute('data-space-pan');
    if (zoomTool.handlePointerDown(event, space) || (mode === 'frame' && !space) || free.handlePointerDown(event, space) ||
        boardResize.handlePointerDown(event, space) || sections.handlePointerDown(event, space)) return;
    const swapHandle = event.target.closest('[data-board-swap-handle]');
    if (swapHandle && !space) { startBoardSwap(event, swapHandle); return; }
    const handle = event.target.closest('[data-board-move-handle]');
    if (handle && !space) { startBoardDrag(event, handle); return; }
    const result = gestureCtrl.beginPointer({
      pointerId: event.pointerId,
      isPrimary: event.isPrimary,
      button: event.button,
      clientX: event.clientX,
      clientY: event.clientY,
      shiftKey: event.shiftKey,
      viewportRect: area.current.getBoundingClientRect(),
      mode,
      space,
      selectedList,
      blockedByControl: Boolean(event.target.closest('[data-canvas-controls]')),
      blockedByInteractive: Boolean(event.target.closest('button,a,input,textarea,select,[contenteditable],[data-board-surface],[data-guide-id],.flow-link-hit')),
      hasAddDraft: review.draft?.type === 'add',
    });
    if (!result.handled) return;
    if (result.preventDefault) event.preventDefault();
    if (result.stopCamera) stopCamera();
    if (result.capturePointer) event.currentTarget.setPointerCapture(event.pointerId);
    if (result.focusViewport) event.currentTarget.focus({ preventScroll: true });
  }

  function movePan(/** @type {any} */ event) {
    if (zoomTool.handlePointerMove(event)) return;
    const result = gestureCtrl.movePointer({
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      viewportRect: area.current.getBoundingClientRect(),
      computeMarqueeHits: marqueeHits,
    });
    if (result.kind === 'marquee' && result.moved) setMarquee(result.marquee);
    else if (result.kind === 'pan' && result.moved) pan(result.dx, result.dy);
  }

  function endPan(/** @type {any} */ event, /** @type {any} */ options = {}) {
    const result = gestureCtrl.endPointer({
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      viewportRect: area.current.getBoundingClientRect(),
      lostCapture: Boolean(options?.lostCapture),
      mode,
      canFreeCanvasChat: Boolean(canCollaborateAgent && !isPublicReview && onFreeCanvasChat),
      inCommentSafeZone: isClientPointInCommentSafeZone({ x: event.clientX, y: event.clientY }),
      computeMarqueeHits: marqueeHits,
    });
    if (result.action === 'none') return;
    if (result.clearMarquee) setMarquee(null);
    if (result.clearPointer) setPointer(null);
    if (result.action === 'zoom-end') { zoomTool.handlePointerEnd(result.previous, event, options); return; }
    if (result.action === 'marquee-commit') {
      latestRef.current.free?.clearDraftSelection?.();
      review.leave();
      guides.setSelected(null);
      onSelect(result.selection, true);
      return;
    }
    if (result.action === 'free-canvas-chat') {
      onFreeCanvasChat({ worldPoint: sections.clientToWorld(result.clientPoint.x, result.clientPoint.y), clientPoint: result.clientPoint });
      return;
    }
    if (result.action === 'clear-selection') clearAllSelections();
  }

  function cancelActiveGesture(/** @type {any} */ pointerId) {
    const cancelled = gestureCtrl.cancelPointer(pointerId);
    if (!cancelled.cancelled) return;
    if (cancelled.clearMarquee) setMarquee(null);
    if (cancelled.cancelZoomBox) latestRef.current.zoomTool?.cancelBox();
  }

  function addAnnotation(/** @type {any} */ board, /** @type {any} */ point, /** @type {any} */ domAnchor) {
    if (area.current.hasAttribute('data-space-pan')) return;
    setPointer(null);
    behavior.current = 'free';
    forwardBoardAnnotation(review, board, point, domAnchor);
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
      data-density={zoomTier.density} data-board-titles-hidden={zoomTier.hideTitles || undefined}
      data-marquee={Boolean(marquee) || undefined}
      data-board-move-enabled={canMoveBoards || undefined} data-board-moving={preview?.moving || elementPreview?.hasBoards || sections.hasMovingBoards || undefined}
      data-board-swapping={preview?.swapping || undefined}
      onPointerDown={beginPan} onPointerMove={(/** @type {any} */ event) => {
        free.moveElementGesture(event); boardResize.handlePointerMove(event); sections.handlePointerMove(event); moveBoardDrag(event); guides.move(event); movePan(event);
        handleCommentPointerMove(event);
      }}
      onPointerLeave={() => { if (mode === 'comment') setPointer(null); }}
      onPointerUp={(/** @type {any} */ event) => { void free.endElementGesture(event); void boardResize.handlePointerUp(event); void sections.handlePointerUp(event); void dropBoard(event); guides.end(event); endPan(event); }}
      onPointerCancel={(/** @type {any} */ event) => {
        free.stopElementGesture(); boardResize.stopGesture(); sections.stopGesture();
        if (boardGesture.current?.id === event.pointerId) stopBoardDrag();
        cancelActiveGesture(event.pointerId);
      }}
      onClickCapture={(/** @type {any} */ event) => {
        if (!gestureCtrl.consumeBoardClickSuppression(event.detail)) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onContextMenuCapture={(/** @type {any} */ event) => {
        if (!boardGesture.current?.touch) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onLostPointerCapture={(/** @type {any} */ event) => {
        if (event.target === area.current) {
          const board = boardGesture.current;
          if (gestureCtrl.shouldRecapture({
            pointerId: event.pointerId,
            buttons: event.buttons,
            boardGesture: board,
            freeRecapture: free.recapture(event.pointerId),
            boardResizeRecapture: boardResize.isRecapturable(event.pointerId),
            sectionsRecapture: sections.isRecapturable(event.pointerId),
          })) {
            try { area.current.setPointerCapture(event.pointerId); } catch { /* 指针已失效 */ }
            return;
          }
          if (event.buttons === 0) { void free.endElementGesture(event); void boardResize.handlePointerUp(event); void sections.handlePointerUp(event, { lostCapture: true }); void dropBoard(event); endPan(event, { lostCapture: true }); }
          else { free.stopElementGesture(); boardResize.stopGesture(); sections.stopGesture(); if (board?.id === event.pointerId) stopBoardDrag(); }
        }
        guides.end(event);
        cancelActiveGesture(event.pointerId);
      }}>
      <BoardContext area={area} guides={guides} bridges={bridges} sources={sources} data={data} runtime={runtime} propertyHistory={propertyHistory} canManageScenarios={canManageScenarios} onFocusBoard={follow} onRefreshScene={onRefreshScene} refreshingScene={refreshingScene} onRefreshAll={onRefreshAll} onOpenExternal={onOpenExternal} onExpandElement={canMoveBoards ? onExpandElement : null} onExpandBranches={canMoveBoards ? onExpandBranches : null} expandingElement={expandingElement} selectedBoardIds={[...selectedBoardIds]} selectedBoardCount={selectedBoardIds.size} onCreateGroup={canMoveBoards ? ((/** @type {any} */ opts) => { void sections.createGroup(opts?.clientX != null ? { boardIds: [], worldPoint: sections.clientToWorld(opts.clientX, opts.clientY) } : { boardIds: opts?.boardIds ?? null }); }) : null} onAutoArrange={canMoveBoards ? ((/** @type {any} */ scopeArg) => { void sections.autoArrange(scopeArg); }) : null} onDeleteBoards={canMoveBoards ? ((/** @type {any} */ ids) => { void onDeleteSelected?.(ids); }) : null} onInspectSection={canMoveBoards ? onInspectBoard : null} onDissolveSection={canMoveBoards ? ((/** @type {any} */ id) => { void sections.dissolveGroup(id); }) : null} onDeleteSection={canMoveBoards ? ((/** @type {any} */ id) => { void sections.deleteGroup(id); }) : null}>
        <div className="canvas-grid" aria-hidden="true" />
        <FlowScene adapter={adapter} scene={paintedScene} active={active} canMoveBoards={canMoveBoards} moving={preview?.moving ? (preview.activeId ?? preview.ids ?? preview.id) : (elementPreview?.moving ? elementPreview.ids : sections.movingIds)} movingSectionId={sections.movingSectionId ?? preview?.sectionIds ?? elementPreview?.sectionIds}
          selected={effectiveSelected} inspectedBoardId={inspectedBoardId} onSelect={select} onInspectBoard={onInspectBoard} onFitSection={canMoveBoards ? sections.fitSectionToContent : undefined} onUnbridgedEditAttempt={onUnbridgedEditAttempt} onPickSurfaceNode={onPickSurfaceNode} selectedNodeId={selectedNodeId} onFollow={follow} overlays={overlays} agents={sceneAgents} changeItems={changeItems} changeBatches={canCollaborateAgent ? changeBatches : noAgents} activeGlowBoardIds={resolvedGlowBoardIds} previews={previews} identities={runtime?.identities} mocks={runtime?.mocks}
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
      <FrameDrawPreview rect={frameDraw.previewRect} />
      {canMoveBoards && toolbarTextIds.length > 0 && <Suspense fallback={null}><FreeTextToolbar area={area} id={toolbarTextIds[0]} fontSize={toolbarFontSize}
        hasFixedWidth={toolbarHasFixedWidth} cameraStore={cameraStore} anchorStore={anchorStore}
        onChange={(/** @type {any} */ value) => { void free.setFontSize(toolbarTextIds, value); }}
        onResetAutoWidth={() => { void free.resetTextAutoWidth(toolbarTextIds); }} /></Suspense>}
      {active && canCollaborateAgent && overlays && sceneAgents.length > 0 && <Suspense fallback={null}><AgentCursorsLayer agents={sceneAgents} scene={paintedScene} bridges={bridges} planeRef={area} cameraStore={cameraStore} anchorStore={anchorStore} /></Suspense>}
      {worldPinLayer}
      {pendingNativePrompt ? (
        <div className="native-bridge-prompt" role="status" data-testid="open-native-prompt">
          <span className="native-bridge-prompt-text">
            {`未找到${formatNativePresentationLabel(pendingNativePrompt.payload?.presentation)}「${formatNativeTargetDisplayName(pendingNativePrompt.payload)}」`}
          </span>
          <div className="native-bridge-prompt-actions">
            {canMoveBoards && propertyHistory?.addScene && (
              <Button size="sm" variant="solid" isLoading={expandingNative} onPress={() => { void handleExpandNativeBoard(); }}>展开为新画板</Button>
            )}
            <Button size="sm" variant="ghost" onPress={() => setPendingNativePrompt(null)}>关闭</Button>
          </div>
        </div>
      ) : activeNotice ? <p className="board-move-notice" role="alert" data-testid={isSectionNotice ? 'section-notice' : undefined}>{activeNotice}</p>
        : refreshingScene && <p className="board-move-notice" role="status" data-testid="scene-refresh-notice">正在刷新当前场景画板…</p>}
      {!suppressEmptyState && scene.id === ':overview' && scene.boards.length === 0 && scene.captions.length === 0 && !(paintedScene.elements?.length) &&
        <div className="ui-canvas-empty"><EmptyState title="还没有画板" hint="添加设计稿后，画板会显示在这里" /></div>}
      <CanvasToolbar onZoomCommand={runZoomCommand} onCreateGroup={canMoveBoards && model ? () => onMode(mode === 'section' ? 'preview' : 'section') : null} onAutoArrange={canMoveBoards && model && (scene.boards.length || scene.captions.some((/** @type {any} */ c) => c.kind === 'section')) ? () => { void sections.autoArrange(); } : null} autoArrangeLabel={selectedBoardIds.size >= 2 ? '自动整理所选画板' : (selectedBoardIds.size === 0 && selectedList.filter((/** @type {any} */ id) => sections.hasSection(id)).length >= 2 ? '自动整理所选分组' : (selectedList.length === 1 && sections.hasSection(selectedList[0]) ? '自动整理分组' : '自动整理'))} hasBoardSelection={selectedBoardIds.size > 0} canEditCanvas={Boolean(canMoveBoards)} canWriteAnnotation={canWriteAnnotation}
        onFocus={scene.boards.length ? () => follow(scene.boards.find((/** @type {any} */ board) => selectedSet.has(board.id))?.id ?? scene.boards[0].id) : undefined}
        mode={mode} onMode={onMode} spacePanning={spacePanning} mobile={mobile}
        overlays={overlays} onToggleOverlays={onToggleOverlays} agentTrigger={agentTrigger} changeSheetTrigger={changeSheetTrigger}
        onUndoAgent={canMoveBoards && !isPublicReview && agentStepCount > 0 && typeof onUndoAgent === 'function' ? () => { void onUndoAgent(); } : null}
        undoAgentPending={Boolean(undoAgentPending)} onOpenCanvasSettings={onOpenCanvasSettings} />
    </section>
    <CanvasAnnotations scene={paintedScene} review={review} bridges={bridges} area={area}
      visible={Boolean(active && (Boolean(review.voice?.isActive) || Boolean(review.active) || Boolean(review.remove) || Boolean(review.draft && review.draft.targetKind !== 'free-canvas') || Boolean(overlays && Array.isArray(review.parked) && review.parked.some((/** @type {any} */ entry) => entry?.targetKind !== 'free-canvas')) || mode === 'comment' || (!(canCollaborateAgent && !isPublicReview) && mode !== 'edit' && overlays)))}
      overlays={overlays} hidePassivePins={Boolean(canCollaborateAgent && !isPublicReview)} hideDraftComposer={Boolean(canCollaborateAgent && !isPublicReview)} suppressedBoardIds={suppressedBoardIds} mode={mode} pointerStore={pointerStore} hasWakeableAgent={hasWakeableAgent} canCreateSession={canCreateSession} directTargetAgent={directTargetAgent} directNeedsAgentPick={directNeedsAgentPick} directLaunchContext={directLaunchContext} directAgents={directAgents} onSelectDirectTargetAgent={onSelectDirectTargetAgent}
      agents={sceneAgents} changeItemsByAnnotationId={changeItemsByAnnotationId}
      onMarkVerified={onMarkVerified} onCompleteComment={onCompleteComment} onMarkHandled={onMarkHandled}
      onPositionMarker={positionMarker} onZoomCluster={expandCluster} parkedDraftHandlers={parkedDraftHandlers} />
  </>;
});
